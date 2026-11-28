import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../',import.meta.url))
const dind = 'docker:29.3.1-dind@sha256:686d2c5464787b0ca42420e0aa03a94fc9781ff9bf8b5ff947614b9fa4c3c3e0'
const execd = 'opensandbox/execd@sha256:6b12d17844ac7167271488302c71934e47f76abb9ddab19ec8529bd1c1c56b23'
const egress = 'opensandbox/egress@sha256:84b98d3b5989a87389c977f6433f8cd3c7998d03aa15aaae41ebcb15b7eb8000'

it.skipIf(process.env.RUN_COMPOSE_TEST !== '1')('recovers an HTTPS Compose installation on a fresh Linux Docker daemon', async () => {
  const temp = await mkdtemp(join(tmpdir(),'cloud-compose-'))
  const tag = 'harness-smoke-' + randomBytes(6).toString('hex')
  const app = tag + ':app', workspace = tag + ':workspace'
  const kit = join(temp,'kit')
  const daemons = new Set<string>()
  const images = new Set<string>()
  function docker(args: string[]) {
    return execFileSync('docker',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:16 << 20,timeout:300_000}).trim()
  }
  const inner = (name: string, ...args: string[]) => docker(['exec','-w','/kit',name,...args])
  const compose = (name: string, ...args: string[]) => inner(name,'docker','compose',...args)
  const fixture = (name: string, mode: string) => compose(name,'run','--rm','--no-deps','-T','-v',
    '/kit/test/integration/backup-fixture.ts:/app/test/integration/backup-fixture.ts:ro','app','node','test/integration/backup-fixture.ts',mode)
  const sql = (name: string, statement: string) => compose(name,'exec','-T','postgres','psql','-XAt','-v','ON_ERROR_STOP=1','-U','harness','-d','harness','-c',statement)
  async function start(name: string) {
    docker(['run','-d','--privileged','--cgroupns','private','--name',name,'--entrypoint','dind',dind,'dockerd','--host=unix:///var/run/docker.sock'])
    daemons.add(name)
    for (let i=0;;i++) {
      try { docker(['exec',name,'docker','info','--format','{{.ID}}']); break }
      catch (error) { if (i===60) throw error; await sleep(500) }
    }
    docker(['cp',kit,name+':/kit'])
    docker(['cp',join(temp,'build.tar'),name+':/kit/build.tar'])
    inner(name,'docker','load','-i','/kit/build.tar')
    inner(name,'rm','/kit/build.tar')
    compose(name,'pull','postgres','lifecycle','edge')
    for (const image of [execd,egress]) inner(name,'docker','pull',image)
    console.log('Prepared isolated Linux Docker Engine',inner(name,'docker','info','--format','{{.ID}}'))
  }
  const password = randomBytes(24).toString('hex')
  const webhook = randomBytes(32).toString('hex')
  function checkEdge(name: string) {
    const program = `
      import assert from 'node:assert/strict';
      import {createHmac} from 'node:crypto';
      const base='https://localhost:18443';
      const headers={authorization:'Basic '+Buffer.from('operator:'+process.env.PASSWORD).toString('base64')};
      assert.equal((await fetch(base+'/api/tasks')).status,401);
      for(const path of ['/','/app.js','/app.css']) {
        const response=await fetch(base+path,{headers});
        assert.equal(response.status,200); assert.ok((await response.text()).length>32);
      }
      const models=await (await fetch(base+'/api/models',{headers})).json();
      assert.ok(models.models.some(m=>m.isDefault && m.provider==='minimax' && m.modelId==='MiniMax-M3'));
      const body=JSON.stringify({zen:'fixture'});
      const opts={method:'POST',body,headers:{'x-github-event':'ping','x-github-delivery':'smoke-ping'}};
      assert.equal((await fetch(base+'/hooks/github',opts)).status,401);
      opts.headers['x-hub-signature-256']='sha256='+createHmac('sha256',process.env.WEBHOOK).update(body).digest('hex');
      for(let i=0;i<2;i++) assert.equal((await fetch(base+'/hooks/github',opts)).status,202);
    `
    compose(name,'cp','edge:/data/caddy/pki/authorities/local/root.crt','/tmp/ca.pem')
    inner(name,'chmod','0444','/tmp/ca.pem')
    inner(name,'docker','run','--rm','--network','host','--env-file','/kit/probe.env','-e','NODE_EXTRA_CA_CERTS=/ca.pem',
      '-v','/tmp/ca.pem:/ca.pem:ro',app,'node','--input-type=module','-e',program)
    expect(sql(name,"SELECT count(*) FROM app.webhook_receipts WHERE delivery='smoke-ping'")).toBe('1')
  }

  try {
    await mkdir(join(kit,'config'),{recursive:true})
    await mkdir(join(kit,'test/integration'),{recursive:true})
    for (const file of ['compose.yaml','config/opensandbox.compose.toml','config/harness.example.json','test/integration/backup.sh','test/integration/backup-fixture.ts']) {
      await copyFile(join(repo,file),join(kit,file))
    }
    // This key is random test data. It has no corresponding GitHub App.
    const { privateKey } = generateKeyPairSync('rsa',{modulusLength:2048})
    await writeFile(join(kit,'fixture.pem'),privateKey.export({type:'pkcs8',format:'pem'}))
    await chmod(join(kit,'fixture.pem'),0o444)
    docker(['build','-t',app,'.'])
    images.add(app)
    docker(['build','-t',workspace,'-f','images/workspace/Dockerfile','.'])
    images.add(workspace)
    docker(['image','save','-o',join(temp,'build.tar'),app,workspace])
    const image = docker(['image','inspect',workspace,'--format','{{.Id}}'])
    await writeFile(join(kit,'.env'),[
      'COMPOSE_PROJECT_NAME='+tag,'POSTGRES_PASSWORD='+randomBytes(24).toString('hex'),'POSTGRES_PORT=55449',
      'GITHUB_APP_ID=1','GITHUB_APP_KEY_PATH=./fixture.pem','HARNESS_USER_OPERATOR_PASSWORD='+password,
      'OPENSANDBOX_API_KEY='+randomBytes(32).toString('hex'),'MINIMAX_API_KEY=offline-compose-fixture',
      'GITHUB_WEBHOOK_SECRET='+webhook,'WORKSPACE_IMAGE='+image,'HARNESS_APP_IMAGE='+app,
      'HARNESS_HTTP_PORT=18080','HARNESS_HTTPS_PORT=18443','HARNESS_PUBLIC_HOST=localhost'
    ].join('\n')+'\n',{mode:0o600})
    await writeFile(join(kit,'probe.env'),'PASSWORD='+password+'\nWEBHOOK='+webhook+'\n',{mode:0o600})

    const source = tag+'-source', target = tag+'-target'
    await start(source)
    // Boot the storage-only development path with no controller secrets.
    inner(source,'sh','-ec',`. ./.env; POSTGRES_PASSWORD="$POSTGRES_PASSWORD" POSTGRES_PORT="$POSTGRES_PORT" docker compose --env-file /dev/null -p "$COMPOSE_PROJECT_NAME" up --wait postgres`)
    const postgres = inner(source,'docker','inspect','-f','{{.Image}}',compose(source,'ps','-q','postgres'))
    inner(source,'docker','run','--rm','--network','host','--entrypoint','pg_isready',postgres,'-h','127.0.0.1','-p','55449','-U','harness')
    expect(()=>inner(source,'env','MINIMAX_API_KEY=','docker','compose','run','--rm','--no-deps','-T','app')).toThrow(/Set MINIMAX_API_KEY/)
    expect(()=>inner(source,'env','OPENSANDBOX_API_KEY=','docker','compose','run','--rm','--no-deps','-T','lifecycle')).toThrow(/Set OPENSANDBOX_API_KEY/)
    const bad = '/tmp/unsupported.toml'
    for (const edit of ['s/type = "sqlite"/type = "unsupported"/', 's/network_mode = "bridge"/network_mode = "host"/']) {
      inner(source,'sh','-ec','sed "$1" config/opensandbox.compose.toml > "$2"','validate',edit,bad)
      expect(()=>compose(source,'run','--rm','--no-deps','-T','-v',bad+':/etc/opensandbox/config.toml:ro','lifecycle')).toThrow(/Unsupported lifecycle/)
    }
    compose(source,'up','--no-build','--wait','--wait-timeout','120')
    checkEdge(source)
    console.log('Verified TLS, authenticated assets, M3 catalog default and webhook redelivery')
    fixture(source,'probe')
    const old = compose(source,'ps','-q','app')
    compose(source,'up','--wait','--no-build','--force-recreate','--no-deps','app')
    expect(compose(source,'ps','-q','app')).not.toBe(old)
    checkEdge(source)
    compose(source,'stop','edge','app')
    console.log(fixture(source,'seed'))
    compose(source,'stop','lifecycle')
    inner(source,'sh','test/integration/backup.sh','backup','/backup')
    const snapshot = inner(source,'cat','/backup/snapshots')
    console.log('Retained native image bytes',inner(source,'docker','image','inspect','--format','{{.Size}}','opensandbox-snapshots:'+snapshot),
      'saved image tar bytes',inner(source,'stat','-c','%s','/backup/images.tar'))
    docker(['cp',source+':/backup',join(temp,'backup')])
    docker(['rm','-fv',source])
    daemons.delete(source)

    await start(target)
    compose(target,'up','--wait','postgres')
    compose(target,'create','--no-build','app')
    expect(inner(target,'docker','image','ls','--filter','reference=opensandbox-snapshots:*','-q')).toBe('')
    inner(target,'sh','-ec','test ! -e /backup')
    docker(['cp',join(temp,'backup'),target+':/backup'])
    inner(target,'sh','test/integration/backup.sh','restore','/backup')
    compose(target,'up','--wait','--no-build','lifecycle')
    console.log(fixture(target,'restore'))
    compose(target,'up','--wait','--no-build')
    checkEdge(target)
    expect(sql(target,"SELECT count(*) FROM app.tasks WHERE phase='waiting' AND checkpoint IS NOT NULL")).toBe('2')
    expect(inner(target,'docker','ps','-q','--filter','label=harness=cloud-agent')).toBe('')
  } finally {
    try {
      for (const name of daemons) docker(['rm','-fv',name])
      for (const image of images) docker(['image','rm',image])
    } finally { await rm(temp,{recursive:true,force:true}) }
  }
},900_000)

.PHONY: workspace-image up

workspace-image:
	docker build -f images/workspace/Dockerfile -t cloud-agent-workspace:local .
	@docker image inspect --format 'WORKSPACE_IMAGE={{.Id}}' cloud-agent-workspace:local

up:
	docker compose up -d --build --wait

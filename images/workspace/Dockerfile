FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends git python3 ca-certificates && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node /workspace && ln -s /dev/shm /home/node/.cache
COPY node_modules/@earendil-works/pi-env/bin/pi-env-linux-arm64/pi-env /tmp/daemon-arm64
COPY node_modules/@earendil-works/pi-env/bin/pi-env-linux-x64/pi-env /tmp/daemon-amd64
RUN install -m 0555 /tmp/daemon-${TARGETARCH} /usr/local/bin/pi-env && rm /tmp/daemon-*
COPY --chmod=0555 images/workspace/digest.py /usr/local/bin/checkout-digest
WORKDIR /workspace
CMD ["/bin/sleep", "infinity"]

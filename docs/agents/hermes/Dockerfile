FROM oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 AS hermes-base

FROM hermes-base AS sweep-bundles
WORKDIR /build
COPY apps/web/src/lib/server/db-dump.ts apps/web/src/lib/server/db-dump.ts
COPY apps/web/src/lib/server/track-match.ts apps/web/src/lib/server/track-match.ts
COPY docs/agents/hermes/scripts/ docs/agents/hermes/scripts/
RUN bun build --target=bun --outdir=/bundles --entry-naming='[name].ts' \
      docs/agents/hermes/scripts/backup-sweep.ts \
      docs/agents/hermes/scripts/capture-sweep.ts \
      docs/agents/hermes/scripts/verify-captures.ts

FROM hermes-base

COPY --from=node:26.15.1-trixie-slim@sha256:733cc443cf6497f7bbaa3e522c0367f36a806b53713eae68cbc28bfbc5e8849b /usr/local/bin/node /usr/local/bin/node
COPY --from=node:26.15.1-trixie-slim@sha256:733cc443cf6497f7bbaa3e522c0367f36a806b53713eae68cbc28bfbc5e8849b /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

COPY --from=ghcr.io/astral-sh/uv:0.13.5@sha256:32a7bb39b496babbd997b0a39a4d66c126bdaf5661b302bf6f06abda8deca6ff /uv /uvx /usr/local/bin/

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg unzip openssh-client dnsutils fonts-dejavu-core libchromaprint-tools jq util-linux \
       curl git ripgrep tini procps python3 less libatomic1 ca-certificates \
  && ca_ver="$(dpkg-query -W -f='${Version}' ca-certificates)" \
  && if ! dpkg --compare-versions "$ca_ver" ge 20250419+deb13u1; then \
       echo "ca-certificates $ca_ver predates the eMudhra distrust (need >= 20250419+deb13u1)" >&2; exit 1; \
     fi \
  && rm -rf /var/lib/apt/lists/* \
  && node --version && npm --version

RUN mkdir -p /opt/hermes-scripts \
  && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp_linux \
       -o /opt/hermes-scripts/yt-dlp \
  && chmod 755 /opt/hermes-scripts/yt-dlp

ENV MUQ_VENV=/opt/muq-venv
ENV HF_HOME=/opt/muq-cache

ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python
RUN uv python install 3.11.15 \
  && uv venv --python 3.11.15 --seed "${MUQ_VENV}" \
  && "${MUQ_VENV}/bin/pip" install --no-cache-dir --upgrade pip \
  && "${MUQ_VENV}/bin/pip" install --no-cache-dir \
       --index-url https://download.pytorch.org/whl/cpu \
       torch==2.12.1 torchaudio==2.11.0 torchvision==0.27.1 \
  && "${MUQ_VENV}/bin/pip" install --no-cache-dir muq==0.1.0 numpy==2.4.4 transformers==5.15.1 \
  && HF_HOME="${HF_HOME}" "${MUQ_VENV}/bin/python" -c \
       "import torch; from muq import MuQ; torch.set_grad_enabled(False); \
        m = MuQ.from_pretrained('OpenMuQ/MuQ-large-msd-iter').eval(); \
        h = m(torch.zeros(1, 24000), output_hidden_states=True).last_hidden_state; \
        assert h.shape[-1] == 1024, tuple(h.shape); print('MuQ forward ok', tuple(h.shape))" \
  && chmod -R a+rX "${MUQ_VENV}" "${HF_HOME}" /opt/uv-python

RUN "${MUQ_VENV}/bin/pip" install --no-cache-dir \
       "numpy==2.4.4" scikit-learn==1.7.2 scipy==1.16.2 \
  && "${MUQ_VENV}/bin/python" -c "import sklearn, scipy; print(sklearn.__version__, scipy.__version__)" \
  && chmod -R a+rX "${MUQ_VENV}"

RUN ver="1.0.36" \
  && arch="$(uname -m)" \
  && case "$arch" in \
       aarch64|arm64) cpu="arm64"; sha="b71b8d383b6b34a34463f9b319c6744f7daf032f462299dd77398b5bd281c8d5" ;; \
       x86_64|amd64)  cpu="x64";   sha="47cb2be42442ba25d5c1cf586d97dc329a477b79574a7127f2d6b4d229f080bc" ;; \
       *) echo "unsupported arch for the boat.dev CLI: $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://github.com/ariana-dot-dev/agent-server/releases/download/boat-cli-v${ver}/boat-linux-${cpu}" \
       -o /usr/local/bin/boat \
  && printf '%s  %s\n' "$sha" /usr/local/bin/boat | sha256sum -c - \
  && chmod 755 /usr/local/bin/boat \
  && /usr/local/bin/boat --no-update --version | grep -qF "$ver"

RUN arch="$(uname -m)" \
  && case "$arch" in \
       aarch64|arm64) cpu="arm64" ;; \
       x86_64|amd64)  cpu="x64" ;; \
       *) echo "unsupported arch for the fluncle binary: $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://github.com/mauricekleine/fluncle/releases/download/v0.305.0/fluncle-linux-${cpu}" \
       -o /usr/local/bin/fluncle \
  && chmod 755 /usr/local/bin/fluncle

RUN arch="$(uname -m)" \
  && case "$arch" in \
       aarch64|arm64) gharch="arm64" ;; \
       x86_64|amd64)  gharch="amd64" ;; \
       *) echo "unsupported arch for gh: $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL "https://github.com/cli/cli/releases/download/v2.102.0/gh_2.102.0_linux_${gharch}.tar.gz" \
       -o /tmp/gh.tar.gz \
  && tar -xzf /tmp/gh.tar.gz -C /tmp \
  && install -m 755 "/tmp/gh_2.102.0_linux_${gharch}/bin/gh" /usr/local/bin/gh \
  && rm -rf /tmp/gh.tar.gz "/tmp/gh_2.102.0_linux_${gharch}"

COPY docs/agents/hermes/scripts/ /opt/hermes-scripts/
COPY --from=sweep-bundles /bundles/ /opt/hermes-scripts/
RUN rm -f /opt/hermes-scripts/*.test.ts \
          /opt/hermes-scripts/bunfig.toml \
          /opt/hermes-scripts/clip-drip-sweep.sh \
 && chmod -R a+rX /opt/hermes-scripts \
 && chmod +x /opt/hermes-scripts/*.sh /opt/hermes-scripts/*.py

COPY apps/cli/assets/fonts/Oxanium-SemiBold.ttf /opt/fonts/Oxanium-SemiBold.ttf
RUN chmod -R a+rX /opt/fonts

RUN npm install -g @anthropic-ai/claude-code@2.1.355
COPY docs/agents/hermes/claude-managed-settings.d /etc/claude-code/managed-settings.d
RUN chmod -R a+rX /etc/claude-code

ENV CLAUDE_CONFIG_DIR=/opt/claude
COPY packages/skills /opt/packages/skills
COPY .agents/skills /opt/claude/skills
RUN chmod -R a+rX /opt/packages/skills /opt/claude/skills \
  && chmod 1777 /opt/claude \
  && test -r /opt/claude/skills/copywriting-fluncle/SKILL.md \
  && test -r /opt/claude/skills/fluncle-label-triage/SKILL.md

COPY packages/skills/fluncle-track-enrichment/scripts /opt/hermes-skills/fluncle-track-enrichment/scripts
RUN chmod -R a+rX /opt/hermes-skills

ARG FLUNCLE_BAKED_FP=unknown
RUN printf '%s' "$FLUNCLE_BAKED_FP" > /opt/.hermes-baked-fp

RUN groupadd --gid 10000 hermes \
  && useradd --uid 10000 --gid 10000 --home-dir /opt/data --no-create-home --shell /bin/sh hermes

COPY docs/agents/hermes/box-entrypoint.sh /usr/local/bin/box-entrypoint
RUN chmod 755 /usr/local/bin/box-entrypoint
WORKDIR /opt/data
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/box-entrypoint"]
CMD []

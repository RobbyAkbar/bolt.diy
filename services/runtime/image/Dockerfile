# Polyglot sandbox for bolt Remote runtime. node:22-bookworm already ships git, curl, gcc/make and python3.
FROM node:22-bookworm

# Extra toolchains, space separated words from: node python dotnet java go php (node and python are always present).
ARG TOOLCHAINS="node python"

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3-pip python3-venv inotify-tools socat ripgrep universal-ctags \
  && rm -rf /var/lib/apt/lists/*

# gitleaks is not in Debian bookworm (only trixie/sid): pinned official release, sha256 checked.
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256_AMD64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_SHA256_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
RUN set -eu; \
  case "$(dpkg --print-architecture)" in \
    amd64) arch=x64; sha=$GITLEAKS_SHA256_AMD64 ;; \
    arm64) arch=arm64; sha=$GITLEAKS_SHA256_ARM64 ;; \
    *) echo "gitleaks: unsupported architecture" >&2; exit 1 ;; \
  esac; \
  curl -fsSL -o /tmp/gitleaks.tgz "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz"; \
  echo "${sha}  /tmp/gitleaks.tgz" | sha256sum -c -; \
  tar -xzf /tmp/gitleaks.tgz -C /usr/local/bin gitleaks; \
  rm /tmp/gitleaks.tgz; \
  gitleaks version

# One case per toolchain word; an unknown word fails the build.
RUN set -eu; \
  export DEBIAN_FRONTEND=noninteractive; \
  apt-get update; \
  for w in $TOOLCHAINS; do \
    case "$w" in \
      node|python) ;; \
      dotnet) \
        curl -fsSL -o /tmp/ms.deb https://packages.microsoft.com/config/debian/12/packages-microsoft-prod.deb; \
        dpkg -i /tmp/ms.deb; rm /tmp/ms.deb; \
        apt-get update; \
        apt-get install -y --no-install-recommends dotnet-sdk-8.0 ;; \
      java) apt-get install -y --no-install-recommends openjdk-17-jdk-headless maven ;; \
      go) \
        echo 'deb http://deb.debian.org/debian bookworm-backports main' > /etc/apt/sources.list.d/backports.list; \
        apt-get update; \
        apt-get install -y --no-install-recommends -t bookworm-backports golang ;; \
      php) apt-get install -y --no-install-recommends php-cli composer ;; \
      *) echo "unknown toolchain: $w (use: node python dotnet java go php)" >&2; exit 1 ;; \
    esac; \
  done; \
  rm -rf /var/lib/apt/lists/*

# Sandboxes are throwaway; let pip install system-wide like it would in a plain container.
ENV PIP_BREAK_SYSTEM_PACKAGES=1

COPY bolt-osc.bashrc /etc/bolt-osc.bashrc
RUN echo '. /etc/bolt-osc.bashrc' >> /etc/bash.bashrc

WORKDIR /home/project
CMD ["sleep", "infinity"]

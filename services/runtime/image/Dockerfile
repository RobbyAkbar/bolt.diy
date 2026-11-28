# Polyglot sandbox for bolt Remote runtime. node:22-bookworm already ships git, curl, gcc/make and python3.
FROM node:22-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3-pip python3-venv inotify-tools socat \
  && rm -rf /var/lib/apt/lists/*

# Sandboxes are throwaway; let pip install system-wide like it would in a plain container.
ENV PIP_BREAK_SYSTEM_PACKAGES=1

COPY bolt-osc.bashrc /etc/bolt-osc.bashrc
RUN echo '. /etc/bolt-osc.bashrc' >> /etc/bash.bashrc

WORKDIR /home/project
CMD ["sleep", "infinity"]

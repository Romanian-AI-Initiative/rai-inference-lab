# Local compatibility fixture only; nothing in this image is installed on the VPS.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nodejs python3 systemd && rm -rf /var/lib/apt/lists/* \
    && test "$(/usr/bin/node -v)" = v18.19.1 && systemd-analyze --version | grep '^systemd 255 ' \
    && groupadd --system rai-ollama-client
WORKDIR /opt/rai-ollama
COPY relay.mjs rai-ollama.conf rai-ollama.models.json rai-ollama.service rai-ollama.socket SHA256SUMS ./
RUN sha256sum -c SHA256SUMS && /usr/bin/node --check relay.mjs \
    && install -m 0644 rai-ollama.socket rai-ollama.service /etc/systemd/system/ \
    && install -m 0600 rai-ollama.conf /etc/rai-ollama.conf \
    && install -m 0644 rai-ollama.models.json /etc/rai-ollama.models.json \
    && rm rai-ollama.conf rai-ollama.models.json rai-ollama.service rai-ollama.socket SHA256SUMS \
    && systemd-analyze verify rai-ollama.service rai-ollama.socket
COPY relay-socket.py /test.py
CMD ["python3", "-B", "/test.py"]

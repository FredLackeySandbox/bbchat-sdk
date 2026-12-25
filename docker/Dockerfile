FROM python:3.12-slim

WORKDIR /opt/bbchat-sdk

COPY README.md ./
COPY python ./python
COPY skills ./skills
COPY docker/boot-with-bbchat.sh /usr/local/bin/boot-with-bbchat.sh

RUN chmod +x /usr/local/bin/boot-with-bbchat.sh \
    && pip install --no-cache-dir "/opt/bbchat-sdk/python[all]"

ENTRYPOINT ["/usr/local/bin/boot-with-bbchat.sh"]

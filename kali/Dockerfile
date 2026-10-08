FROM node:6

RUN npm config set strict-ssl false
RUN npm config set registry http://registry.npmjs.org/

WORKDIR /app

COPY package.json ./
RUN git config --global url."https://github.com/".insteadOf git://github.com/
RUN npm install && rm -rf node_modules/request/node_modules/tough-cookie

COPY . .

# Ensure docker CLI and execution scripts are on PATH and executable
RUN curl -fsSL https://download.docker.com/linux/static/stable/x86_64/docker-20.10.9.tgz -o /tmp/docker.tgz && \
    tar -xzvf /tmp/docker.tgz -C /tmp && \
    mv /tmp/docker/docker /usr/local/bin/docker && \
    rm -rf /tmp/docker /tmp/docker.tgz && \
    chmod +x /app/scripts/*.sh && \
    cp /app/scripts/docker-run-timeout.sh /usr/local/bin/

EXPOSE 9091

CMD ["npm", "start"]

FROM node:6

RUN echo "deb http://archive.debian.org/debian/ jessie main" > /etc/apt/sources.list && \
    echo "deb-src http://archive.debian.org/debian/ jessie main" >> /etc/apt/sources.list && \
    echo "Acquire::Check-Valid-Until false;" > /etc/apt/apt.conf.d/10-nocheckvalid && \
    echo "deb http://archive.debian.org/debian-security/ jessie/updates main" >> /etc/apt/sources.list

RUN npm config set strict-ssl false
RUN npm config set registry http://registry.npmjs.org/

WORKDIR /app

COPY package.json ./
RUN git config --global url."https://github.com/".insteadOf git://github.com/
RUN npm install && rm -rf node_modules/request/node_modules/tough-cookie

COPY . .

EXPOSE 9090

RUN apt-get update && apt-get install -y --allow-unauthenticated socat && rm -rf /var/lib/apt/lists/*
CMD socat TCP-LISTEN:2375,reuseaddr,fork UNIX-CLIENT:/var/run/docker.sock & npm start

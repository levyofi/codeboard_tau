FROM node:6

# Install global dependencies
RUN echo "deb http://archive.debian.org/debian/ jessie main" > /etc/apt/sources.list && \
    echo "deb-src http://archive.debian.org/debian/ jessie main" >> /etc/apt/sources.list && \
    echo "Acquire::Check-Valid-Until false;" > /etc/apt/apt.conf.d/10-nocheckvalid && \
    apt-get update && apt-get install -y --force-yes graphicsmagick && rm -rf /var/lib/apt/lists/*
RUN npm config set strict-ssl false
RUN npm config set registry http://registry.npmjs.org/
RUN npm install -g bower@1.8.8 grunt-cli@1.2.0

WORKDIR /app

# Copy package and install dependencies
COPY package.json ./
RUN git config --global url."https://github.com/".insteadOf git://github.com/
RUN npm install && rm -rf node_modules/connect-busboy/node_modules/busboy

# Copy bower.json and install frontend dependencies
# We allow root since this is in docker
COPY bower.json .bowerrc ./
RUN bower install --allow-root

# Copy the rest of the application
COPY . .

# Build the frontend (if needed) or run grunt serve
# We will just expose port and use grunt serve
EXPOSE 3000

CMD ["grunt", "serve"]

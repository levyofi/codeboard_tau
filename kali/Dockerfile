FROM node:6

RUN npm config set strict-ssl false
RUN npm config set registry http://registry.npmjs.org/

WORKDIR /app

COPY package.json ./
RUN git config --global url."https://github.com/".insteadOf git://github.com/
RUN npm install && rm -rf node_modules/request/node_modules/tough-cookie

COPY . .

EXPOSE 9091

CMD ["npm", "start"]

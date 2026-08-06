'use strict';

module.exports = {

  env: 'development',

  envFolder: 'app',

  db: {
    database: 'codeboard',
    username: 'codeboard',
    password: 'codeboard_pass',
    host: 'mysql'
  },

  mongo: {
    uri: 'mongodb://mongo/fullstack-dev'
  },

  mantra : {
    ip: 'mantra',
    url: 'http://mantra',
    port: 9090
  },

  kali: {
    url: 'http://kali',
    port: 9091
  },

  tara: {
    url: 'http://mantra',
    port: 9090
  }

};

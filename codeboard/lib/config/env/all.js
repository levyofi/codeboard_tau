'use strict';

var path = require('path');

// determine the path of the folder where server.js lives (go backwards from lib/config/env)
var rootPath = path.normalize(__dirname + '/../../..');

module.exports = {

  // the port on which Codeboard runs
  port: process.env.PORT || 3000,

  // path to the root folder
  root: rootPath,

  // where to store users' profile pictures
  userProfileImagePath: 'images/users/profiles',

  // where the default user profile pictures are located
  userProfileDefaultImagePath:'images/users/defaults',

  // settings for project data and image file uploads (CSV/TXT/PNG/JPG by owners and TAs)
  upload: {
    maxProjectDataFileSizeMB: parseInt(process.env.MAX_PROJECT_FILE_UPLOAD_MB, 10) || 45,
    allowedProjectDataExtensions: ['.csv', '.txt', '.png', '.jpg', '.jpeg']
  },

  // settings of the MYSQL database
  db: {
    port: '3306',
    host: '127.0.0.1',
    username: 'mysqlUser',
    password: 'mysqlPassword'
  },

  // settings of the Mongo database
  mongo: {
    options: {
      db: {
        safe: true
      }
    }
  },

  codeboard: {
    // protocol and hostname that's presented when announcing a WebSocket address (e.g. to connect to a container)
    // If empty, the client browser dynamically uses its current origin (wss:// for HTTPS tunnel, ws:// for localhost)
    wsHostname: process.env.CODEBOARD_WS_HOSTNAME || process.env.WS_HOSTNAME || ''
  },

  // settings of the Mantra service (for compiling and running programs)
  mantra: {
    // Mantra is our service
    ip: '127.0.0.1',
    url: 'http://127.0.0.1',
    port: 9090,
    cookieName: 'CoboMantraId',
    lectureDebugSessionTimeoutSeconds: 7200
  },

  // settings of the Kali service (for unit-testing programs)
  kali: {
    // Kali is our testing service
    url: 'http://127.0.0.1',
    port: 9091
  },

  // Tara is our tool service; might be the same physical server as Mantra
  tara: {
    url: 'http://127.0.0.1',
    port: 9090
  },

  // configuration for nodemailer as used in mailSrv (to send welcome email, email password reset etc.)
  // list of pre-configured services: https://github.com/andris9/nodemailer-wellknown#supported-services
  email: {
    service: process.env.EMAIL_SERVICE || '', // e.g. Gandi
    user: process.env.EMAIL_USER || '', // e.g. myUser
    password: process.env.EMAIL_PASSWORD || '', // e.g. s3%$#@#%34zJL53

    // the email address from which emails are send (welcome email, password reset email)
    // this address will show as the sender of the email
    defaultEmail: process.env.BREVO_SENDER_EMAIL || process.env.EMAIL_DEFAULT || 'noreply@codeboard.lifetau.cc'
  },

  brevo: {
    apiKey: process.env.BREVO_API_KEY || '',
    senderEmail: process.env.BREVO_SENDER_EMAIL || 'noreply@codeboard.lifetau.cc',
    senderName: process.env.BREVO_SENDER_NAME || 'Codeboard',
    replyTo: process.env.BREVO_REPLY_TO || 'codeboard.lifetau@gmail.com'
  },

  // configuration for session data
  sessionSettings: {
    name: 'codeboard',
    secret: 'evmdoaafxeosuqsifcpnbmdhvxeam',

    // we persisted sessions using Mongo database (except when testing)
    mongoStoreDbName: 'codeboardSession'
  }
};

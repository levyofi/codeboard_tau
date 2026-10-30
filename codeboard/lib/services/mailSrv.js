/**
 * Created by hce on 06/05/15.
 *
 * This service provides functionality to
 * send official Codeboard emails.
 *
 */

var db = require('../models'),
  nodemailer = require('nodemailer'),
  Promise = require('bluebird'),
  config = require('../config/config.js');


var https = require('https');

// create reusable transport object (using default SMTP transport if service configured)
var transport = null;
if (config.email && config.email.service) {
  transport = Promise.promisifyAll(nodemailer.createTransport({
    service: config.email.service,
    auth: {
      user: config.email.user,
      pass: config.email.password
    }
  }));
}

/**
 * Sends an email via Brevo transactional API
 */
var sendMailViaBrevo = function (aFrom, aTo, aSubject, aText) {
  return new Promise(function (resolve, reject) {
    var senderEmail = (config.brevo && config.brevo.senderEmail) || aFrom || 'noreply@codeboard.lifetau.cc';
    var senderName = (config.brevo && config.brevo.senderName) || 'Codeboard';
    var replyToEmail = (config.brevo && config.brevo.replyTo) || 'codeboard.lifetau@gmail.com';

    var payload = {
      sender: { name: senderName, email: senderEmail },
      replyTo: { name: 'Codeboard Support', email: replyToEmail },
      to: [{ email: aTo }],
      subject: aSubject,
      textContent: aText
    };

    var postData = JSON.stringify(payload);

    var options = {
      hostname: 'api.brevo.com',
      port: 443,
      path: '/v3/smtp/email',
      method: 'POST',
      headers: {
        'api-key': config.brevo.apiKey,
        'Content-Type': 'application/json',
        'accept': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    var req = https.request(options, function (res) {
      var data = '';
      res.on('data', function (chunk) { data += chunk; });
      res.on('end', function () {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            resolve(data);
          }
        } else {
          reject(new Error('Brevo API error (' + res.statusCode + '): ' + data));
        }
      });
    });

    req.on('error', function (err) {
      reject(err);
    });

    req.write(postData);
    req.end();
  });
};

/**
 * Sends an email through Brevo (if configured) or SMTP transport.
 * @param {String} aFrom sender address of the email
 * @param {String} aTo receiver address of the email
 * @param {String} aSubject the email's subject
 * @param {String} aText the email's text
 * @return {Promise} a bluebird promise
 */
var sendMail = function (aFrom, aTo, aSubject, aText) {
  if (config.brevo && config.brevo.apiKey) {
    return sendMailViaBrevo(aFrom, aTo, aSubject, aText);
  }
  if (transport) {
    return transport.sendMailAsync ({
      from: aFrom, to: aTo, subject: aSubject, text: aText
    });
  }
  return Promise.reject(new Error('Email service not configured.'));
};


/**
 * Sends the welcome email to the given user
 * @param aUsername the Codeboard username (use in the welcome message)
 * @param aUserEmail the user's email address used in the signup
 */
var sendWelcomeMail = function (aUsername, aUserEmail) {

  // template for the welcome email
  var welcomeMail = {
    from: config.email.defaultEmail,
    to: aUserEmail,
    subject: 'Welcome to Codeboard',
    text: 'Welcome ' + aUsername + ',\n\n' +
      'Thank you for signing up for Codeboard!\n\n' +
      "In case you ever forget your password, we'll use this email address to send you a new one.\n\n" +
      'Happy hacking :)\n'
  };

  // send the mail and return a promise
  return sendMail(welcomeMail.from, welcomeMail.to, welcomeMail.subject, welcomeMail.text);
};


/**
 * Sends an email with a new password
 * @param {String} aEmail the address to where to send the new password
 * @param {String} aNewPassword the new password
 * @return {Promise} promise that resolves to nodemailer values (error, info)
 */
var sendResetPasswordMail = function (aEmail, aNewPassword) {

  // template for the reset password email
  var resetMail = {
    from: config.email.defaultEmail,
    to: aEmail,
    subject: 'Password reset for Codeboard',
    text: "You're receiving this email because you requested a password reset " +
      "for your Codeboard user account.\n\n" +
    'Your new password is: ' + aNewPassword + '\n\n' +
    "After signing in you can change your password again (in the user profile settings).\n\n" +
    'Happy hacking :)\n'
  };

  // send the mail and return a promise
  return sendMail(resetMail.from, resetMail.to, resetMail.subject, resetMail.text);
};

/**
 * Sends an email with a secure link to reset the password
 * @param {String} aEmail recipient email
 * @param {String} aResetUrl full reset link with token
 */
var sendResetPasswordLinkMail = function (aEmail, aResetUrl) {
  var resetMail = {
    from: config.email.defaultEmail,
    to: aEmail,
    subject: 'Password reset for Codeboard',
    text: "You're receiving this email because you requested a password reset " +
      "for your Codeboard user account.\n\n" +
      "Please click on the following link (or copy and paste it into your browser) to choose a new password:\n\n" +
      aResetUrl + "\n\n" +
      "This link is valid for 1 hour.\n\n" +
      "If you did not request a password reset, you can safely ignore this email; " +
      "your password will remain unchanged.\n\n" +
      "Happy hacking :)\n"
  };

  return sendMail(resetMail.from, resetMail.to, resetMail.subject, resetMail.text);
};

// export the service functions
exports.sendMail = sendMail;
exports.sendWelcomeMail = sendWelcomeMail;
exports.sendResetPasswordMail = sendResetPasswordMail;
exports.sendResetPasswordLinkMail = sendResetPasswordLinkMail;


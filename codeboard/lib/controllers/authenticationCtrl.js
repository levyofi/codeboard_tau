/**
 * Created by haches on 7/10/14.
 *
 * Controller that handles the authentication,
 * in particualr login and logout.
 *
 */

var passport = require('passport'),
  crypto = require('crypto'),
  db = require('../models'),
  logSrv = require('../services/logSrv.js'),
  mailSrv = require('../services/mailSrv.js'),
  coboUtil = require('../util.js'),
  roleCtrl = require('./roleCtrl.js');



var login = function(req, res, next) {
  passport.authenticate('local', function(err, user, info) {

    if (err) {
      return next(err);
    }

    if (!user) {
      logSrv.addPageLog(logSrv.events.failedSigninEvent(req));
      return res.json(401, {
        message: 'Wrong username or password.',
        authenticated: false,
        resetPasswordLink: '/passwordreset',
        resetPasswordUrl: '/passwordreset'
      });
    }

    req.logIn(user, function(err) {
      if (err) {
        return next(err);
      }
      logSrv.addPageLog(logSrv.events.signinEvent(req, user.username));

      roleCtrl.canUserManageAnyRoles(user.id)
        .then(function(canManage) {
          return res.json(200, {username: user.username, authenticated: true, canManageRoles: canManage});
        })
        .catch(function() {
          return res.json(200, {username: user.username, authenticated: true, canManageRoles: false});
        });
    });
  })(req, res, next);
};


var logout = function(req, res) {
  logSrv.addPageLog(logSrv.events.signoutEvent(req));
  req.logout();
  res.send(200);
};


var isAuthenticated = function(req, res) {
  if(req.isAuthenticated()) {
    roleCtrl.canUserManageAnyRoles(req.user.id)
      .then(function(canManage) {
        res.json(200, {username: req.user.username, canManageRoles: canManage});
      })
      .catch(function() {
        res.json(200, {username: req.user.username, canManageRoles: false});
      });
  } else {
    res.json(401, {message: 'The user is not authenticated.'});
  }
};


var resetPassword = function (req, res) {

  // first we validate the request
  req.checkBody('email', 'Email may not be empty.').notEmpty();
  req.checkBody('email', 'Invalid email. Provide a valid email address.').isEmail();

  var valErrors = req.validationErrors();
  if(valErrors) {
    res.json(400, {msg: 'There have been validation errors. '});
  }
  else {
    var _email = req.body.email;

    db.User
      .find({
        where: {email: _email}
      })
      .then(function(usr) {

        if(usr != null) {
          // Generate a cryptographically secure token
          var token = crypto.randomBytes(32).toString('hex');
          usr.resetPasswordToken = token;
          usr.resetPasswordExpires = new Date(Date.now() + 3600000); // 1 hour from now

          return usr.save()
            .then(function() {
              var rawHost = (req.get('host') || '').toLowerCase().trim();
              var allowedLocalHosts = ['localhost:3000', 'localhost:3080', '127.0.0.1:3000', '127.0.0.1:3080'];
              var baseUrl = 'https://codeboard.lifetau.cc';
              if (allowedLocalHosts.indexOf(rawHost) !== -1) {
                baseUrl = 'http://' + rawHost;
              }
              var resetUrl = baseUrl + '/passwordreset/' + token;

              return mailSrv.sendResetPasswordLinkMail(usr.email, resetUrl);
            })
            .then(function () {
              res.json(200, {msg: 'A password reset link has been sent to your email.'});
            })
            .catch(function(err) {
              console.log("Server.AuthCtrl - Error sending reset link email: " + (err.message || JSON.stringify(err)));
              res.json(500, {msg: 'Error sending email to reset password'});
            });
        }
        else {
          // no user with the given email found
          res.json(403, {msg: 'The provided email is not registered.'});
        }
      })
      .catch(function(err) {
        console.log("Server.AuthCtrl - Database error in resetPassword: " + (err.message || JSON.stringify(err)));
        res.json(500, {msg: 'Error processing password reset request'});
      });
  }
};

/**
 * Checks if a given password reset token is valid and not expired.
 */
var verifyResetToken = function (req, res) {
  var token = req.params.token;
  if (!token) {
    return res.json(400, {valid: false, msg: 'Missing reset token.'});
  }

  db.User
    .find({
      where: {resetPasswordToken: token},
      attributes: ['id', 'username', 'email', 'resetPasswordExpires']
    })
    .then(function(usr) {
      if (!usr) {
        return res.json(404, {valid: false, msg: 'Password reset link is invalid or has expired.'});
      }

      if (new Date() > new Date(usr.resetPasswordExpires)) {
        return res.json(400, {valid: false, msg: 'Password reset link has expired. Please request a new one.'});
      }

      res.json(200, {valid: true, username: usr.username});
    })
    .catch(function(err) {
      console.log("Server.AuthCtrl - Error verifying reset token: " + (err.message || JSON.stringify(err)));
      res.json(500, {valid: false, msg: 'Error verifying reset token.'});
    });
};

/**
 * Sets a new password using a verified reset token.
 */
var setNewPasswordWithToken = function (req, res) {
  var token = req.params.token;
  req.checkBody('password', 'Password must be at least 6 characters.').notEmpty().isLength(6);

  var valErrors = req.validationErrors();
  if (valErrors) {
    return res.json(400, {msg: 'Password must be at least 6 characters.'});
  }

  var newPassword = req.body.password;

  db.User
    .find({
      where: {resetPasswordToken: token}
    })
    .then(function(usr) {
      if (!usr) {
        return res.json(404, {msg: 'Password reset link is invalid or has expired.'});
      }

      if (new Date() > new Date(usr.resetPasswordExpires)) {
        return res.json(400, {msg: 'Password reset link has expired. Please request a new one.'});
      }

      // Update password (triggers hashing setter in User model) and clear token
      usr.password = newPassword;
      usr.resetPasswordToken = null;
      usr.resetPasswordExpires = null;

      return usr.save()
        .then(function() {
          res.json(200, {msg: 'Password has been reset successfully.'});
        });
    })
    .catch(function(err) {
      console.log("Server.AuthCtrl - Error setting new password with token: " + (err.message || JSON.stringify(err)));
      res.json(500, {msg: 'Error updating password.'});
    });
};

exports.login = login;
exports.logout = logout;
exports.isAuthenticated = isAuthenticated;
exports.resetPassword = resetPassword;
exports.verifyResetToken = verifyResetToken;
exports.setNewPasswordWithToken = setNewPasswordWithToken;

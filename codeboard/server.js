'use strict';

require('./lib/patches/mysqlLongPacketPatch');

var express = require('express'),
  path = require('path'),
  fs = require('fs'),
  bodyParser = require('body-parser'),
  util = require('util'),
  expressValidator = require('express-validator'),
  session = require('express-session'),
  mongoStore = require('connect-mongo')(session),
  passport = require('passport'),
  compression = require('compression'),
  busboy = require('connect-busboy'),
  httpProxy = require('http-proxy'),
  url = require('url'),
  config = require('./lib/config/config.js');

/**
 * Main application file
 *
 * Note: consider storing express settings in a separate file: require('./lib/config/express')(app);
 */

// Set default node environment to development
var env = process.env.NODE_ENV = process.env.NODE_ENV || 'development';

// get an express instance
var app = express();



// Enable HTTP compression (gzip/deflate) for all responses
app.use(compression());

// Allow iframe embedding across LMS domains and ensure cross-site cookies work for LTI
app.use(function(req, res, next) {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors *");

  var originalSetHeader = res.setHeader;
  res.setHeader = function(key, val) {
    if (key && key.toLowerCase() === 'set-cookie') {
      if (Array.isArray(val)) {
        val = val.map(function(c) {
          if (c.indexOf('SameSite') === -1) {
            c += '; SameSite=None; Secure';
          }
          return c;
        });
      } else if (typeof val === 'string' && val.indexOf('SameSite') === -1) {
        val += '; SameSite=None; Secure';
      }
    }
    return originalSetHeader.call(res, key, val);
  };

  next();
});

if (env == 'development') {
  // Only inject livereload if explicitly requested in local development (avoid blocking remote/tunnel connections on unreachable port 35729)
  if (process.env.ENABLE_LIVERELOAD === 'true') {
    app.use(require('connect-livereload')());
  }

  // Cache vendor dependencies for 7 days (vendor files do not change)
  app.use('/bower_components', express.static(path.join(config.root, 'app/bower_components'), {
    maxAge: '7d'
  }));

  // Ensure app scripts and styles are not cached by CDN/proxies as public static assets
  app.use('/scripts', function(req, res, next) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });
  app.use('/styles', function(req, res, next) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  app.use(express.static(path.join(config.root, '.tmp')));
  app.use(express.static(path.join(config.root, 'app'), {
    maxAge: 0
  }));

  app.set('views', config.root + '/app/views');
}

if(env == 'production') {
  app.use(express.static(path.join(config.root, 'public'), {
    maxAge: '7d'
  }));
  app.set('views', config.root + '/views');
}



app.use(busboy());
app.use(bodyParser.json({limit: '250mb'}));
app.use(bodyParser.urlencoded({limit: '250mb', extended: true}));
app.use(expressValidator());


app.engine('html', require('ejs').renderFile);
app.set('view engine', 'html');


// set configuration for settings
if (env !== 'test') {
  // by default we persist sessions using the Mongo database
  app.use(session(
    {
      name: config.sessionSettings.name,
      secret: config.sessionSettings.secret,
      cookie: {maxAge: 30 * 24 * 60 * 60 * 1000}, // session expires after 30 days (unit is ms)
      resave: true,
      saveUninitialized: true,
      store: new mongoStore({db: config.sessionSettings.mongoStoreDbName, host: 'mongo', clear_interval: 6 * 3600}) // clear interval removes expired sessions every 6h (unit is sec)
    }
  ));
} else {
  // when testing we don't want to use the mongo store but in-memory store for sessions
  app.use(session(
    {
      name: config.sessionSettings.name,
      secret: config.sessionSettings.secret
    }
  ));
}


//use passport session
app.use(passport.initialize());
app.use(passport.session());
require('./lib/config/passport.js'); // configure passport & set strategy


// Create the server using app
var server = require('http').createServer(app);


// Create a proxy server that redirects WebSocket request directly to the Docker daemon.
var wsLoadBalancer = httpProxy.createProxyServer({target: 'ws://' + config.mantra.ip + ':' + config.mantra.port, changeOrigin: true});
// Intercept upgrade events (from http to WS) and forward the to docker daemon
server.on('upgrade', function(req, socket, head) {

  var urlObject = url.parse(req.url, true);
  var mantraNode = urlObject.query ? urlObject.query.mantra : undefined;

  if (mantraNode) {
    req.headers['cookie'] = 'CoboMantraId=' + mantraNode;
  }

  wsLoadBalancer.ws(req, socket, head);
});

// listen to error
wsLoadBalancer.on('error', function (err, req, res) {
  console.log('---\n' + (new Date(Date.now())).toLocaleString('en-US') + ' HTTP-Proxy Error:');
  console.log(err);
  console.log('---');
});


// load the routes only after setting static etc. Otherwise the files won't be served correctly
require('./lib/routes')(app);


var db = require('./lib/models');

// Ensure existing databases upgrade MEDIUMTEXT columns (16MB max) to LONGTEXT (supports 45MB+ files)
var ensureLongTextColumns = function() {
  var Promise = require('bluebird');
  var targets = [
    { table: 'Files', column: 'content' },
    { table: 'UserProjects', column: 'files' },
    { table: 'Submissions', column: 'userFilesDump' },
    { table: 'Submissions', column: 'hiddenFilesDump' }
  ];

  return Promise.each(targets, function(t) {
    return db.sequelize.query(
      "SELECT DATA_TYPE, CHARACTER_SET_NAME, COLLATION_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '" + t.table + "' AND COLUMN_NAME = '" + t.column + "'"
    ).then(function(rows) {
      var col = rows && rows[0] && rows[0][0] ? rows[0][0] : (rows && rows[0] ? rows[0] : null);
      if (col && col.DATA_TYPE && col.DATA_TYPE.toLowerCase() !== 'longtext') {
        var charsetClause = '';
        if (col.CHARACTER_SET_NAME) {
          charsetClause += ' CHARACTER SET ' + col.CHARACTER_SET_NAME;
          if (col.COLLATION_NAME) {
            charsetClause += ' COLLATE ' + col.COLLATION_NAME;
          }
        }
        console.log('Upgrading ' + t.table + '.' + t.column + ' column from ' + col.DATA_TYPE + ' to LONGTEXT' + charsetClause + '...');
        return db.sequelize.query('ALTER TABLE `' + t.table + '` MODIFY COLUMN `' + t.column + '` LONGTEXT' + charsetClause);
      }
    }).catch(function(err) {
      console.warn('Warning: could not verify/upgrade ' + t.table + '.' + t.column + ' column type:', err && err.message ? err.message : err);
    });
  });
};

// Ensure existing databases upgrade LtiSessions columns to hold long CCX URLs and identifiers
var ensureLtiSessionColumns = function() {
  return db.sequelize.query(
    "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'LtiSessions' AND COLUMN_NAME IN ('lisOutcomeServiceUrl', 'lisResultSourcedid', 'userId', 'oauthNonce')"
  ).then(function(rows) {
    var colRows = (rows && Array.isArray(rows[0])) ? rows[0] : rows;
    if (!Array.isArray(colRows) || colRows.length === 0) {
      return;
    }

    var alterClauses = [];
    colRows.forEach(function(col) {
      var name = col.COLUMN_NAME;
      var dtype = col.DATA_TYPE ? col.DATA_TYPE.toLowerCase() : '';
      var maxLen = Number(col.CHARACTER_MAXIMUM_LENGTH || 0);

      if ((name === 'lisOutcomeServiceUrl' || name === 'lisResultSourcedid') &&
          dtype !== 'text' && dtype !== 'mediumtext' && dtype !== 'longtext') {
        alterClauses.push('MODIFY COLUMN `' + name + '` TEXT CHARACTER SET utf8 COLLATE utf8_general_ci');
      } else if ((name === 'userId' || name === 'oauthNonce') &&
                 dtype === 'varchar' && maxLen > 0 && maxLen < 512) {
        alterClauses.push('MODIFY COLUMN `' + name + '` VARCHAR(512) CHARACTER SET utf8 COLLATE utf8_general_ci');
      }
    });

    if (alterClauses.length > 0) {
      console.log('Upgrading LtiSessions columns (' + alterClauses.join(', ') + ')...');
      return db.sequelize.query('ALTER TABLE `LtiSessions` ' + alterClauses.join(', '));
    }
  }).catch(function(err) {
    console.warn('Warning: could not verify/upgrade LtiSessions column types:', err && err.message ? err.message : err);
  });
};

if (env == 'development') {
  // Disable the foreign key constraints before trying to sync the models.
  // Otherwise, we're likely to violate a constraint while dropping a table.
  db.sequelize.query('SET FOREIGN_KEY_CHECKS = 0')
    .spread(function(res, meta) {
      return db.sequelize.sync({force: false});
    })
    .then(function() {
      return db.sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
    })
    .then(function() {
      return ensureLongTextColumns();
    })
    .then(function() {
      return ensureLtiSessionColumns();
    })
    .then(function() {
      server.listen(config.port, function () {

        // add the template projects to the db; note that this is an async operation
        var templateProjects = require('./lib/config/dbTemplateProjects.js');
        templateProjects.addAllTemplateProjects();

        console.log('Codeboard server listening on port %d in %s mode', config.port, app.get('env'));
      });
    });
  }


if(env == 'production') {
  ensureLongTextColumns()
    .then(function() {
      return ensureLtiSessionColumns();
    })
    .then(function() {
      // start the server
      server.listen(config.port, function () {
        console.log('Codeboard server listening on port %d in %s mode', config.port, app.get('env'));
      });
    });
}


// Expose app
module.exports = app;

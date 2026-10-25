/**
 * CLI script to import projects from a zip file into a user account.
 *
 * Usage:
 *   node scripts/import_projects.js --username <username> --zip <path_to_zip> [--overwrite]
 */

'use strict';

var path = require('path'),
  fs = require('fs'),
  db = require('../lib/models'),
  importSrv = require('../lib/services/importSrv.js');

// Parse command line arguments
var args = process.argv.slice(2);
var username = null;
var zipPath = null;
var overwrite = true;

for (var i = 0; i < args.length; i++) {
  if (args[i] === '--username' && args[i + 1]) {
    username = args[i + 1];
    i++;
  } else if (args[i] === '--zip' && args[i + 1]) {
    zipPath = args[i + 1];
    i++;
  } else if (args[i] === '--overwrite') {
    overwrite = true;
  } else if (args[i] === '--no-overwrite') {
    overwrite = false;
  }
}

if (!username || !zipPath) {
  console.error('Usage: node scripts/import_projects.js --username <username> --zip <path_to_zip> [--overwrite|--no-overwrite]');
  process.exit(1);
}

var resolvedZipPath = path.resolve(zipPath);
if (!fs.existsSync(resolvedZipPath)) {
  console.error('Error: Zip file not found at: ' + resolvedZipPath);
  process.exit(1);
}

console.log('Connecting to database...');
db.sequelize.sync().then(function() {
  return db.User.find({where: {username: username}});
}).then(function(user) {
  if (!user) {
    console.error('Error: User "' + username + '" not found in database.');
    process.exit(1);
  }

  console.log('Found user: ' + user.username + ' (ID: ' + user.id + ')');
  console.log('Importing from: ' + resolvedZipPath + ' (overwrite: ' + overwrite + ')...');

  return importSrv.importZip(resolvedZipPath, user, {overwrite: overwrite});
}).then(function(result) {
  console.log('\n=== Import Summary ===');
  console.log('Total projects in archive: ' + result.total);
  console.log('Created or updated: ' + result.createdOrUpdated);
  console.log('--------------------------------------------------');
  result.results.forEach(function(r) {
    console.log('ID: ' + r.id + ' | Name: ' + r.name + ' | Language: ' + (r.language || 'N/A') + ' | Files: ' + r.fileCount + ' | Status: ' + r.status);
  });
  console.log('--------------------------------------------------');
  console.log('Import completed successfully!');
  process.exit(0);
}).catch(function(err) {
  console.error('Import failed:', err);
  process.exit(1);
});

'use strict';

var db = require('./lib/models');
var aiService = require('./lib/services/aiService.js');

console.log('======================================================');
console.log('TESTING MAIN.PY ENFORCEMENT & NON-PYTHON FALLBACK');
console.log('======================================================\n');

var passed = 0;
var total = 0;

function assert(condition, message, details) {
  total++;
  if (condition) {
    passed++;
    console.log('  [PASS]', message);
    return true;
  } else {
    console.error('  [FAIL]', message, details || '');
    return false;
  }
}

var csvBogusCode = 'name,gender,count\nMary,F,7065\nAnna,F,2604\nEmma,F,2003\nElizabeth,F,1939\nMinnie,F,1746\n';

console.log('1. Testing getPredictOutputQuestion with targetFilename: "names.csv" and CSV code...');
aiService.getPredictOutputQuestion(182493, 'test_user', csvBogusCode, '', [], null, 'names.csv').then(function(predictRes) {
  console.log('\n--- PREDICT OUTPUT RESPONSE ---');
  console.log('Question:', predictRes.question);
  console.log('Snippet:', predictRes.codeSnippet);
  console.log('Options:', predictRes.options);
  console.log('Correct:', predictRes.correctOption);
  console.log('Explanation:', predictRes.explanation);
  console.log('-------------------------------\n');

  assert(!!predictRes.question, 'getPredictOutputQuestion returned a question');
  assert(predictRes.question.indexOf('name,gender,count') === -1, 'Question does NOT ask about raw CSV header');
  assert(predictRes.codeSnippet && predictRes.codeSnippet.indexOf('name,gender,count') === -1, 'Snippet targets Python code, not CSV');
  assert(Array.isArray(predictRes.options) && predictRes.options.length === 4, 'Has 4 options');

  console.log('\n2. Testing getHintLadder with targetFilename: "names.csv" and CSV code...');
  return aiService.getHintLadder(182493, 'test_user', csvBogusCode, '', [], 3, 'names.csv');
}).then(function(hintRes) {
  console.log('\n--- HINT RESPONSE ---');
  console.log(hintRes.explanation);
  console.log('---------------------\n');

  assert(hintRes.hasError === true, 'getHintLadder detects presence of warning in main.py');
  assert(hintRes.isWarning === true, 'getHintLadder correctly flags as isWarning: true (evaluated main.py, NOT CSV syntax error)');
  assert(hintRes.errorType === 'FutureWarning', 'getHintLadder extracts errorType: FutureWarning');
  assert(hintRes.explanation.indexOf('SyntaxError') === -1, 'Did NOT crash with SyntaxError on CSV');

  console.log('\n3. Testing runAndExplain with targetFilename: "names.csv" and CSV code...');
  return aiService.runAndExplain(182493, 'test_user', csvBogusCode, '', [], '', null, false, 'names.csv');
}).then(function(explainRes) {
  console.log('\n--- EXPLAIN RESPONSE ---');
  console.log(explainRes.explanation);
  console.log('------------------------\n');

  assert(explainRes.isWarning === true, 'runAndExplain correctly executed main.py with warning');
  assert(explainRes.errorType === 'FutureWarning', 'runAndExplain errorType is FutureWarning');
  assert(explainRes.explanation.indexOf('SyntaxError') === -1, 'runAndExplain did NOT crash on CSV');

  console.log('\n4. Testing chatWithTutor with targetFilename: "names.csv" and CSV code...');
  return aiService.chatWithTutor(182493, 'test_user', csvBogusCode, '', [], 'What does my code do?', 'names.csv');
}).then(function(chatRes) {
  console.log('\n--- CHAT RESPONSE ---');
  console.log(chatRes.reply);
  console.log('---------------------\n');

  assert(!!chatRes.reply, 'chatWithTutor returned a reply');

  console.log('\n======================================================');
  console.log('SUMMARY: ' + passed + ' / ' + total + ' assertions passed.');
  console.log('======================================================\n');

  process.exit(passed === total ? 0 : 1);
}).catch(function(err) {
  console.error('Fatal test error:', err);
  process.exit(1);
});

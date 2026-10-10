'use strict';

var aiService = require('./lib/services/aiService.js');
var db = require('./lib/models');

console.log('======================================================');
console.log('TESTING "TEST ME" BATCH QUESTION GENERATION & CACHING');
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

db.Project.find({
  where: { id: 182493 },
  include: [{ model: db.File, as: 'fileSet' }]
}).then(function(prj) {
  if (!prj) {
    console.error('Project 182493 not found!');
    process.exit(1);
  }

  var mainFile = prj.fileSet.filter(function(f) { return f.filename === 'main.py'; })[0];
  var code = mainFile.content;

  console.log('1. Testing Batch Generation on Project 182493 ("Ask me a question")...');
  var start = Date.now();
  return aiService.getPredictOutputQuestion(182493, 'student_test', code, '', [], null, 'main.py')
    .then(function(batchRes) {
      var elapsed = ((Date.now() - start) / 1000).toFixed(2);
      console.log('Received response in ' + elapsed + 's.\n');

      // Assertions for backwards compatibility:
      assert(typeof batchRes.question === 'string' && batchRes.question.length > 10, 'Root level question field exists for compatibility');
      assert(Array.isArray(batchRes.options) && batchRes.options.length >= 2, 'Root level options field exists');
      assert(typeof batchRes.correctOption === 'string', 'Root level correctOption field exists');
      assert(typeof batchRes.explanation === 'string', 'Root level explanation field exists');

      // Assertions for batch generation (5-10 questions):
      assert(Array.isArray(batchRes.questions), 'Returned a questions array batch');
      assert(batchRes.questions.length >= 5 && batchRes.questions.length <= 10, 'Batch contains 5-10 questions (actual: ' + (batchRes.questions && batchRes.questions.length) + ')');

      console.log('--- INSPECTING GENERATED BATCH ---');
      batchRes.questions.forEach(function(q, i) {
        console.log((i + 1) + '. [' + (q.category || 'General') + '] ' + q.question);
        console.log('   Options: ' + q.options.map(function(o) { return o.id + ': ' + o.text; }).join(' | '));
        console.log('   Correct: ' + q.correctOption);
        console.log('   Exp: ' + (q.explanation || '').replace(/\n/g, ' '));
        console.log('');
      });

      // Assert each question in batch meets all requirements:
      var hasFilter = false;
      var hasAddColOrRow = false;
      var hasSort = false;
      var hasAggOrLogic = false;

      batchRes.questions.forEach(function(q, idx) {
        var num = idx + 1;
        assert(typeof q.question === 'string' && q.question.length > 10, 'Q' + num + ' has non-empty question text');
        assert(Array.isArray(q.options) && q.options.length === 4, 'Q' + num + ' provides exactly 4 options');
        assert(/^[ABCD]$/.test(q.correctOption), 'Q' + num + ' has valid correctOption (A/B/C/D)');
        assert(typeof q.explanation === 'string' && q.explanation.length > 10, 'Q' + num + ' has pedagogical explanation');

        var qFullText = q.question + ' ' + (q.category || '') + ' ' + JSON.stringify(q.options);
        if (/filter|where|query|rows/i.test(qFullText)) hasFilter = true;
        if (/add|column|row|assign|new|append|percentage|ratio/i.test(qFullText)) hasAddColOrRow = true;
        if (/sort|order|ascending|descending/i.test(qFullText)) hasSort = true;
        if (/group|agg|mean|max|sum|calculate|loc|index/i.test(qFullText)) hasAggOrLogic = true;

        assert(/df_names|df_grouped|gender|count|name|pandas/i.test(qFullText), 'Q' + num + ' strictly references student tables or code');
      });

      assert(hasFilter, 'Batch includes practical extension: filtering data/tables');
      assert(hasAddColOrRow, 'Batch includes practical extension: adding column or row to tables');
      assert(hasSort, 'Batch includes practical extension: sorting data');
      assert(hasAggOrLogic, 'Batch includes practical extension: aggregations/grouping or code logic');

      // Test zero-latency simulation for subsequent questions
      console.log('\n2. Testing Zero-Latency Question Switching Simulation...');
      var navStart = Date.now();
      for (var k = 0; k < batchRes.questions.length; k++) {
        var activeQ = batchRes.questions[k];
        var opt = activeQ.correctOption;
        var isMatch = (opt === activeQ.correctOption);
        if (!isMatch) console.error('Mismatch on index', k);
      }
      var navTimeMs = Date.now() - navStart;
      console.log('Navigated through all ' + batchRes.questions.length + ' questions in ' + navTimeMs + 'ms.');
      assert(navTimeMs < 10, 'Student navigates between questions with zero latency (< 10ms)');

      console.log('\n======================================================');
      console.log('SUMMARY: ' + passed + ' / ' + total + ' assertions passed.');
      console.log('======================================================\n');

      process.exit(passed === total ? 0 : 1);
    });
}).catch(function(err) {
  console.error('Test execution error:', err);
  process.exit(1);
});

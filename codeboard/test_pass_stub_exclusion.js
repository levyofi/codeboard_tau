'use strict';

var aiService = require('./lib/services/aiService.js');

console.log('=================================================================');
console.log('TESTING "TEST ME" EXCLUSION OF FUNCTIONS CONTAINING ONLY "PASS"');
console.log('=================================================================\n');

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

// 1. UNIT TESTS: detectEmptyPassFunctions
console.log('1. Testing detectEmptyPassFunctions detection...');

var stubCode1 = 'def calculate_score(df):\n    pass\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(stubCode1)) === JSON.stringify(['calculate_score']),
  'Detects simple def with pass');

var stubCode2 = 'def filter_adults(df):\n    """Filter adults from dataframe."""\n    pass\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(stubCode2)) === JSON.stringify(['filter_adults']),
  'Detects docstring + pass');

var stubCode3 = 'def process_data(data):\n    # TODO: student implement\n    \'\'\'Processes data\'\'\'\n    # Another comment\n    pass\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(stubCode3)) === JSON.stringify(['process_data']),
  'Detects docstring + comments + pass');

var stubCode4 = 'def stub(): pass\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(stubCode4)) === JSON.stringify(['stub']),
  'Detects single-line def with pass');

var completedCode = 'def add(a, b):\n    return a + b\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(completedCode)) === JSON.stringify([]),
  'Does NOT flag completed function as pass stub');

var nestedPassCode = 'def check(x):\n    if x > 0:\n        pass\n    return x\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(nestedPassCode)) === JSON.stringify([]),
  'Does NOT flag function with inner pass statement');

var mixedCode = 'def helper(x):\n    return x * 2\n\ndef student_task(items):\n    """Complete this."""\n    pass\n';
assert(JSON.stringify(aiService.detectEmptyPassFunctions(mixedCode)) === JSON.stringify(['student_task']),
  'Correctly isolates pass stub in mixed codebase');

// 2. UNIT TESTS: Dynamic Pool Question Generation with Pass Stubs
console.log('\n2. Testing dynamic pool fallback with pass stubs...');

var onlyStubCode = 'def solve_exercise(items):\n    """Students implement this."""\n    pass\n';
var dynQuestions = aiService.detectEmptyPassFunctions(onlyStubCode);
assert(dynQuestions.length === 1 && dynQuestions[0] === 'solve_exercise', 'Stub identified before generating pool');

// 3. INTEGRATION TEST: General Python code where function contains only "pass"
console.log('\n3. Testing getPredictOutputQuestion on General Python code with pass stub...');

var studentStubCode = 'def find_duplicates(numbers):\n    """Student exercise: return list of duplicate values."""\n    pass\n';

aiService.getPredictOutputQuestion(182493, 'student_test', studentStubCode, '', [], null, 'main.py')
  .then(function(res) {
    assert(!!res && Array.isArray(res.questions) && res.questions.length >= 5,
      'Generated question batch (count: ' + (res.questions && res.questions.length) + ')');

    var stubMentionCount = 0;
    res.questions.forEach(function(q, i) {
      var fullText = q.question + ' ' + (q.codeSnippet || '') + ' ' + JSON.stringify(q.options) + ' ' + (q.explanation || '');
      if (/\bfind_duplicates\b/.test(fullText)) {
        stubMentionCount++;
      }
    });

    assert(stubMentionCount === 0,
      'ZERO questions mention or query "find_duplicates" stub (found ' + stubMentionCount + ' mentions)');

    res.questions.forEach(function(q, idx) {
      assert(typeof q.question === 'string' && q.question.length > 10, 'Q' + (idx + 1) + ' has valid text');
      assert(Array.isArray(q.options) && q.options.length === 4, 'Q' + (idx + 1) + ' has exactly 4 options');
      assert(/^[ABCD]$/.test(q.correctOption), 'Q' + (idx + 1) + ' has valid correctOption');
      assert(typeof q.explanation === 'string' && q.explanation.length > 5, 'Q' + (idx + 1) + ' has explanation');
    });

    // 4. INTEGRATION TEST: Pandas code with active DataFrame and pass stub function
    console.log('\n4. Testing getPredictOutputQuestion on Pandas code with pass stub function...');
    var pandasWithStub = 'import pandas as pd\n\n' +
      'df_sales = pd.DataFrame({\n' +
      '    "product": ["apple", "banana", "orange"],\n' +
      '    "price": [1.5, 0.8, 2.0],\n' +
      '    "sold": [100, 150, 80]\n' +
      '})\n\n' +
      'def calculate_revenue(df):\n' +
      '    """Exercise: compute revenue column."""\n' +
      '    pass\n';

    return aiService.getPredictOutputQuestion(182493, 'student_test', pandasWithStub, '', [], null, 'main.py');
  })
  .then(function(pandasRes) {
    assert(!!pandasRes && Array.isArray(pandasRes.questions) && pandasRes.questions.length >= 5,
      'Generated Pandas question batch (count: ' + (pandasRes.questions && pandasRes.questions.length) + ')');

    var stubMentionCount = 0;
    pandasRes.questions.forEach(function(q, i) {
      var fullText = q.question + ' ' + (q.codeSnippet || '') + ' ' + JSON.stringify(q.options) + ' ' + (q.explanation || '');
      if (/\bcalculate_revenue\b/.test(fullText)) {
        stubMentionCount++;
      }
    });

    assert(stubMentionCount === 0,
      'ZERO questions mention or query "calculate_revenue" stub in Pandas code (found ' + stubMentionCount + ' mentions)');

    var referencesDf = false;
    pandasRes.questions.forEach(function(q) {
      var text = q.question + ' ' + JSON.stringify(q.options);
      if (/df_sales|product|price|sold/i.test(text)) {
        referencesDf = true;
      }
    });

    assert(referencesDf, 'Questions properly target active dataset (df_sales) instead of exercise stub');

    console.log('\n=================================================================');
    console.log('SUMMARY: ' + passed + ' / ' + total + ' assertions passed.');
    console.log('=================================================================\n');

    if (passed === total) {
      console.log('ALL TESTS PASSED!');
      process.exit(0);
    } else {
      console.error('SOME TESTS FAILED!');
      process.exit(1);
    }
  })
  .catch(function(err) {
    console.error('UNEXPECTED ERROR:', err);
    process.exit(1);
  });

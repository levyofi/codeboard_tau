'use strict';

function detectEmptyPassFunctions(code) {
  if (!code || typeof code !== 'string') return [];
  var lines = code.split('\n');
  var emptyFunctions = [];
  var i = 0;

  while (i < lines.length) {
    var line = lines[i];
    // Check for function definition: def func_name(...)
    var defMatch = line.match(/^([ \t]*)def\s+([a-zA-Z_]\w*)\s*\(/);
    if (defMatch) {
      var baseIndent = defMatch[1].length;
      var fnName = defMatch[2];

      var colonIdx = line.indexOf(':');
      // If header spans multiple lines until ':'
      while (i < lines.length && colonIdx === -1) {
        i++;
        if (i < lines.length) {
          colonIdx = lines[i].indexOf(':');
        }
      }

      var afterColon = '';
      if (colonIdx !== -1 && i < lines.length) {
        afterColon = lines[i].substring(colonIdx + 1).trim();
      }

      var bodyLines = [];
      if (afterColon) {
        bodyLines.push(afterColon);
      }

      i++;
      while (i < lines.length) {
        var bodyLine = lines[i];
        // Empty lines or whitespace lines belong to body
        if (bodyLine.trim() === '') {
          bodyLines.push(bodyLine);
          i++;
          continue;
        }

        // Measure indentation
        var indentMatch = bodyLine.match(/^([ \t]*)/);
        var currentIndent = indentMatch ? indentMatch[1].length : 0;

        // If indent is less than or equal to def base indent, function body ended
        if (currentIndent <= baseIndent) {
          break;
        }

        bodyLines.push(bodyLine);
        i++;
      }

      var bodyText = bodyLines.join('\n');
      // Strip docstrings """...""" and '''...'''
      var stripped = bodyText.replace(/"""[\s\S]*?"""/g, '').replace(/'''[\s\S]*?'''/g, '');
      // Strip comments: # ...
      stripped = stripped.replace(/#[^\n]*/g, '');
      var trimmed = stripped.trim();

      // Check if body contains only pass (or ellipsis / NotImplementedError)
      var isOnlyPass = /^(?:pass\s*;?\s*|\.\.\.\s*|raise\s+NotImplementedError(?:\([^)]*\))?\s*)+$/.test(trimmed);
      if (isOnlyPass) {
        emptyFunctions.push(fnName);
      }

      continue;
    }
    i++;
  }

  return emptyFunctions;
}

// TEST CASES
var tests = [
  {
    name: 'Simple def with pass',
    code: 'def calculate_score(df):\n    pass\n',
    expected: ['calculate_score']
  },
  {
    name: 'Def with docstring and pass',
    code: 'def filter_adults(df):\n    """Filter adults from dataframe."""\n    pass\n',
    expected: ['filter_adults']
  },
  {
    name: 'Def with single quote docstring and comments and pass',
    code: 'def process_data(data):\n    # TODO: student implement\n    \'\'\'Processes data\'\'\'\n    # Another comment\n    pass\n',
    expected: ['process_data']
  },
  {
    name: 'Single line def with pass',
    code: 'def stub(): pass\n',
    expected: ['stub']
  },
  {
    name: 'Multi-line def parameters with pass',
    code: 'def multi_param(\n    a,\n    b\n):\n    pass\n',
    expected: ['multi_param']
  },
  {
    name: 'Completed function (should NOT be detected as pass)',
    code: 'def add(a, b):\n    return a + b\n',
    expected: []
  },
  {
    name: 'Function with pass inside an if statement (should NOT be detected)',
    code: 'def check(x):\n    if x > 0:\n        pass\n    return x\n',
    expected: []
  },
  {
    name: 'Docstring containing the word pass with real code (should NOT be detected)',
    code: 'def run(x):\n    """Do not pass here."""\n    return x * 2\n',
    expected: []
  },
  {
    name: 'Multiple functions: one completed, one pass stub',
    code: 'def helper(x):\n    return x * 2\n\ndef student_task(items):\n    """Complete this."""\n    pass\n',
    expected: ['student_task']
  },
  {
    name: 'Multiple pass stubs',
    code: 'def task1():\n    pass\n\ndef task2(a):\n    """Doc"""\n    pass\n',
    expected: ['task1', 'task2']
  }
];

var allPassed = true;
tests.forEach(function(t) {
  var actual = detectEmptyPassFunctions(t.code);
  var pass = JSON.stringify(actual) === JSON.stringify(t.expected);
  if (pass) {
    console.log('[PASS]', t.name, '->', actual);
  } else {
    allPassed = false;
    console.error('[FAIL]', t.name, 'Expected:', t.expected, 'Got:', actual);
  }
});

if (allPassed) {
  console.log('\nAll 10 tests passed successfully!');
} else {
  process.exit(1);
}

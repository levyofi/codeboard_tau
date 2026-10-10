'use strict';

var http = require('http');
var fs = require('fs');
var config = require('../config/config');
var mongoose = require('mongoose');
var mantraSrv = require('./mantraSrv.js');
var db = require('../models');

// Configuration
var AI_PROVIDER = process.env.AI_PROVIDER || 'ollama'; // 'ollama' or 'codex'
var CODEX_HOST = process.env.CODEX_HOST || null;
var CODEX_PORT = parseInt(process.env.CODEX_PORT || '11435', 10);
var OLLAMA_HOST = process.env.OLLAMA_HOST || 'codeboard-ollama';
var OLLAMA_PORT = parseInt(process.env.OLLAMA_PORT || '11434', 10);
var AI_MODEL = process.env.AI_MODEL || 'qwen2.5-coder:7b';

/**
 * Dynamically resolves the host machine IP from the container default gateway
 */
function getDockerHostIp() {
  if (CODEX_HOST) return CODEX_HOST;
  try {
    var route = fs.readFileSync('/proc/net/route', 'utf8');
    var lines = route.trim().split('\n');
    for (var i = 1; i < lines.length; i++) {
      var parts = lines[i].split('\t');
      if (parts[1] === '00000000') {
        var gwHex = parts[2];
        return [
          parseInt(gwHex.substring(6, 8), 16),
          parseInt(gwHex.substring(4, 6), 16),
          parseInt(gwHex.substring(2, 4), 16),
          parseInt(gwHex.substring(0, 2), 16)
        ].join('.');
      }
    }
  } catch(e) {}
  return '172.19.0.1';
}

exports.setAiProvider = function(provider) {
  if (provider === 'codex' || provider === 'ollama') {
    AI_PROVIDER = provider;
  }
  return AI_PROVIDER;
};

exports.getAiProvider = function() {
  return AI_PROVIDER;
};

/**
 * Checks whether the terminal output actually contains an error or warning
 */
function hasErrorOrWarning(errorText) {
  if (!errorText || typeof errorText !== 'string') return false;
  var trimmed = errorText.trim();
  if (!trimmed) return false;
  return /(?:Error|Exception|Traceback|Warning|failed|abort|exit status [1-9]|line \d+, in)/i.test(trimmed);
}

/**
 * Checks if code looks like non-Python data (e.g., CSV, JSON, raw text)
 */
function isLikelyNonPython(code) {
  if (!code || typeof code !== 'string') return true;
  var trimmed = code.trim();
  if (!trimmed) return true;
  // If it starts with JSON array or object
  if (/^\s*[\[\{]/.test(trimmed) && /[\]\}]\s*$/.test(trimmed)) {
    return true;
  }
  // Check if it has python constructs
  var hasPythonKeywords = /(?:def\s+|import\s+|from\s+|class\s+|print\s*\(|for\s+|while\s+|if\s+|elif\s+|else:|return\b|df\b|df_|pd\.)/.test(trimmed);
  if (!hasPythonKeywords) {
    // If lines look like CSV data (e.g. Mary,F,7065)
    var sampleLines = trimmed.split('\n').filter(function(l) { return l.trim().length > 0; }).slice(0, 10);
    var csvLikeLines = sampleLines.filter(function(l) { return l.indexOf(',') !== -1; });
    if (sampleLines.length > 0 && csvLikeLines.length >= Math.ceil(sampleLines.length * 0.8)) {
      return true;
    }
  }
  return false;
}

/**
 * Loads project python file (defaults to targetFilename or main.py) from the database
 */
function getProjectFileContent(projectId, filename) {
  filename = (filename && filename.toLowerCase().endsWith('.py')) ? filename : 'main.py';
  return db.Project.find({
    where: { id: parseInt(projectId, 10) },
    include: [{ model: db.File, as: 'fileSet' }]
  }).then(function(prj) {
    if (!prj || !prj.fileSet) return '';
    for (var i = 0; i < prj.fileSet.length; i++) {
      if (prj.fileSet[i].filename === filename && prj.fileSet[i].content && !isLikelyNonPython(prj.fileSet[i].content)) {
        return prj.fileSet[i].content;
      }
    }
    for (var j = 0; j < prj.fileSet.length; j++) {
      if (prj.fileSet[j].filename === 'main.py' && prj.fileSet[j].content) {
        return prj.fileSet[j].content;
      }
    }
    return '';
  });
}

// MongoDB Schema for AI Tutor Analytics (per-project tracking)
var Schema = mongoose.Schema;

var aiTutorLogSchema = new Schema({
  projectId: { type: Number, index: true },
  userName: { type: String, index: true },
  action: { type: String, index: true }, // 'hint_ladder', 'run_and_explain', 'predict_output', 'quiz', 'chat'
  hintLevel: { type: Number, default: 1 }, // 1, 2, or 3
  errorType: { type: String, default: 'none' }, // e.g. 'IndexError', 'SyntaxError', 'RecursionError'
  promptSnippet: { type: String, default: '' },
  responseSnippet: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now, index: true }
});

var AiTutorLogModel = mongoose.model('aitutorlog', aiTutorLogSchema);

/**
 * Generic helper to send request to LLM backend (Codex or Ollama)
 */
function queryOllama(messages, temperature, retries) {
  if (typeof retries !== 'number') retries = 2;

  var isCodex = (AI_PROVIDER === 'codex');
  var targetHost = isCodex ? getDockerHostIp() : OLLAMA_HOST;
  var targetPort = isCodex ? CODEX_PORT : OLLAMA_PORT;
  var targetModel = isCodex ? 'codex' : AI_MODEL;

  return new Promise(function(resolve, reject) {
    var payload = JSON.stringify({
      model: targetModel,
      messages: messages,
      temperature: typeof temperature === 'number' ? temperature : 0.3
    });

    var options = {
      hostname: targetHost,
      port: targetPort,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    var req = http.request(options, function(res) {
      var body = '';
      res.on('data', function(chunk) {
        body += chunk;
      });
      res.on('end', function() {
        try {
          var parsed = JSON.parse(body);
          if (parsed && parsed.choices && parsed.choices.length > 0) {
            resolve(parsed.choices[0].message.content);
          } else if (parsed && parsed.error) {
            reject(new Error(parsed.error.message || (isCodex ? 'Codex' : 'Ollama') + ' API error'));
          } else {
            reject(new Error('Unexpected ' + (isCodex ? 'Codex' : 'Ollama') + ' response format'));
          }
        } catch (e) {
          reject(new Error('Failed to parse ' + (isCodex ? 'Codex' : 'Ollama') + ' JSON: ' + e.message + ' (Raw: ' + body.substring(0, 200) + ')'));
        }
      });
    });

    req.on('error', function(err) {
      if (isCodex && retries === 0) {
        console.warn('[queryAiBackend] Codex bridge failed (' + (err && err.message) + '), falling back to Ollama...');
        AI_PROVIDER = 'ollama';
        return queryOllama(messages, temperature, 1).then(resolve, reject);
      }
      if (retries > 0) {
        console.warn('[queryAiBackend] Transient network error (' + (err && err.message) + '), retrying in 600ms... (' + retries + ' attempts left)');
        setTimeout(function() {
          queryOllama(messages, temperature, retries - 1).then(resolve, reject);
        }, 600);
      } else {
        reject(err);
      }
    });

    req.setTimeout(90000, function() {
      req.abort();
      if (retries > 0) {
        console.warn('[queryAiBackend] Request timed out, retrying in 600ms... (' + retries + ' attempts left)');
        setTimeout(function() {
          queryOllama(messages, temperature, retries - 1).then(resolve, reject);
        }, 600);
      } else {
        reject(new Error('Request timed out to ' + (isCodex ? 'Codex' : 'Ollama')));
      }
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Checks whether the errorText represents only a non-fatal warning (e.g. FutureWarning, DeprecationWarning)
 * rather than a fatal crash/exception.
 */
function isWarningOnly(errorText) {
  if (!errorText || typeof errorText !== 'string') return false;
  var hasFatalError = /([A-Z][a-zA-Z]*(?:Error|Exception)):/.test(errorText) ||
                      /Traceback \(most recent call last\):/i.test(errorText) ||
                      /compilation failed/i.test(errorText) ||
                      /syntaxerror/i.test(errorText) ||
                      /recursionerror/i.test(errorText) ||
                      /indexerror/i.test(errorText) ||
                      /exit status [1-9]/i.test(errorText);
  if (hasFatalError) return false;
  return /([A-Z][a-zA-Z]*Warning):/i.test(errorText) || /warning:/i.test(errorText);
}

/**
 * Extracts specific warning message lines from output.
 */
function extractWarningDetails(errorText) {
  if (!errorText || typeof errorText !== 'string') return '';
  var lines = errorText.split('\n');
  var warningLines = [];
  var capture = false;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (/(?:Warning|FutureWarning|DeprecationWarning|UserWarning):/i.test(line)) {
      capture = true;
      warningLines.push(line);
    } else if (capture) {
      if (line.trim().startsWith('keys,') || line.trim().startsWith('warnings.') || line.trim().startsWith('self.') || line.trim().startsWith('return ')) {
        warningLines.push(line);
      } else {
        capture = false;
      }
    }
  }
  return warningLines.length > 0 ? warningLines.join('\n') : errorText;
}

/**
 * Extracts error or warning name from stderr/traceback (e.g. IndexError, SyntaxError, TypeError, FutureWarning)
 */
function extractErrorType(errorText) {
  if (!errorText || typeof errorText !== 'string') return 'General';

  // Check fatal errors first
  var errorMatch = errorText.match(/([A-Z][a-zA-Z]*(?:Error|Exception)):/);
  if (errorMatch) return errorMatch[1];
  if (errorText.toLowerCase().indexOf('syntaxerror') !== -1) return 'SyntaxError';
  if (errorText.toLowerCase().indexOf('indexerror') !== -1) return 'IndexError';
  if (errorText.toLowerCase().indexOf('recursionerror') !== -1) return 'RecursionError';
  if (errorText.toLowerCase().indexOf('compilation failed') !== -1) return 'CompileError';

  // Check warnings
  var warningMatch = errorText.match(/([A-Z][a-zA-Z]*Warning):/);
  if (warningMatch) return warningMatch[1];
  if (/warning:/i.test(errorText)) return 'Warning';

  return 'RuntimeError';
}


/**
 * Log an AI interaction to MongoDB for Owner/TA reporting
 */
function logInteraction(projectId, userName, action, hintLevel, errorType, promptSnippet, responseSnippet) {
  try {
    var entry = new AiTutorLogModel({
      projectId: parseInt(projectId, 10),
      userName: userName || 'anonymous',
      action: action,
      hintLevel: hintLevel || 1,
      errorType: errorType || 'General',
      promptSnippet: (promptSnippet || '').substring(0, 1000),
      responseSnippet: (responseSnippet || '').substring(0, 1000),
      createdAt: new Date()
    });
    entry.save(function(err) {
      if (err) console.error('[AiService] Failed to save aiTutorLog:', err);
    });
  } catch (e) {
    console.error('[AiService] Error logging AI interaction:', e);
  }
}

/**
 * Executes the complete Python project in a sandboxed Mantra container,
 * capturing actual stdout and any runtime errors/tracebacks.
 */
function executeFullProgram(projectId, code, targetFilename) {
  projectId = parseInt(projectId, 10);
  if (!targetFilename || typeof targetFilename !== 'string' || !targetFilename.toLowerCase().endsWith('.py')) {
    targetFilename = 'main.py';
  }

  if (!projectId) return Promise.resolve(null);

  return db.Project.find({
    where: { id: projectId },
    include: [{ model: db.File, as: 'fileSet' }]
  }).then(function(prj) {
    if (!prj) return null;

    // Fallback: if code is empty or non-python, load content from targetFilename or main.py in project
    if (!code || typeof code !== 'string' || !code.trim() || isLikelyNonPython(code)) {
      if (prj.fileSet) {
        for (var i = 0; i < prj.fileSet.length; i++) {
          if (prj.fileSet[i].filename === targetFilename && prj.fileSet[i].content && !isLikelyNonPython(prj.fileSet[i].content)) {
            code = prj.fileSet[i].content;
            break;
          }
        }
        if (!code || isLikelyNonPython(code)) {
          for (var j = 0; j < prj.fileSet.length; j++) {
            if (prj.fileSet[j].filename === 'main.py' && prj.fileSet[j].content) {
              code = prj.fileSet[j].content;
              targetFilename = 'main.py';
              break;
            }
          }
        }
      }
    }

    if (!code) return null;

    var files = [];
    if (prj.fileSet) {
      prj.fileSet.forEach(function(f) {
        if (!f.filename || f.filename === targetFilename || f.filename === 'codeboard.json') return;
        var fullPath = (f.path ? f.path + '/' : '') + f.filename;
        fullPath = fullPath.replace(/^\/+/, '');
        if (fullPath.indexOf('Root/') !== 0) fullPath = 'Root/' + fullPath;
        if (f.content) {
          files.push({ filename: fullPath, content: f.content });
        }
      });
    }

    files.push({
      filename: 'Root/codeboard.json',
      content: JSON.stringify({ MainFileForRunning: targetFilename })
    });

    files.push({
      filename: 'Root/' + targetFilename,
      content: code
    });

    return mantraSrv.compile({
      language: 'Python',
      action: 'compile',
      stream: false,
      files: files
    }).then(function(mantraRes) {
      var output = (mantraRes && mantraRes.output) ? mantraRes.output : '';
      return {
        output: output,
        hasError: hasErrorOrWarning(output)
      };
    }).catch(function(err) {
      console.warn('[executeFullProgram] Mantra run failed:', err);
      return null;
    });
  }).catch(function(err) {
    console.warn('[executeFullProgram] Database query failed:', err);
    return null;
  });
}

/**
 * Statically sanitizes and repairs common LLM mistakes in generated Python scaffolds.
 * Specifically handles:
 * 1. Omitted groupby key: df[['col']].groupby('key') -> df[['key', 'col']].groupby('key')
 * 2. Inappropriate advice to use .loc to filter non-numeric columns
 */
function sanitizeHintScaffold(reply) {
  if (!reply || typeof reply !== 'string') return reply;

  var repaired = reply;

  // 1. Detect and repair omitted groupby key in df[['col']].groupby('key')
  // Do NOT replace if preceded by negative phrasing ("instead of", "rather than", "avoid", "never", "not")
  repaired = repaired.replace(/(instead\s+of\s+`?|rather\s+than\s+`?|avoid\s+`?|never\s+`?|not\s+`?)?([a-zA-Z_]\w*\s*\[\s*\[\s*[\x27"][^\x27"]+[\x27"](?:\s*,\s*[\x27"][^\x27"]+[\x27"])*\s*\]\s*\]\s*\.\s*groupby\s*\(\s*[\x27"][^\x27"]+[\x27"]\s*\))/gi, function(fullMatch, negativePrefix, codeMatch) {
    if (negativePrefix) {
      return fullMatch;
    }
    var parseRegex = /([a-zA-Z_]\w*)\s*\[\s*\[\s*([\x27"][^\x27"]+[\x27"](?:\s*,\s*[\x27"][^\x27"]+[\x27"])*)\s*\]\s*\]\s*\.\s*groupby\s*\(\s*([\x27"][^\x27"]+[\x27"])\s*\)/;
    var parts = codeMatch.match(parseRegex);
    if (parts) {
      var dfName = parts[1];
      var colsStr = parts[2];
      var keyStr = parts[3];
      var rawKey = keyStr.replace(/[\x27"]/g, '');
      if (colsStr.indexOf(rawKey) === -1) {
        return dfName + '[[' + keyStr + ', ' + colsStr + ']].groupby(' + keyStr + ')';
      }
    }
    return codeMatch;
  });

  // 2. Collapse any tautological "use X instead of X"
  repaired = repaired.replace(/use\s+(`?[^`\n]+`?)\s+instead\s+of\s+\1/gi, 'use $1');
  repaired = repaired.replace(/use\s+(`?[^`\n]+`?)\s+rather\s+than\s+\1/gi, 'use $1');

  // 3. Remove misleading .loc advice for non-numeric columns
  repaired = repaired.replace(/-\s*Use\s+(?:the\s+)?`?\.loc`?\s+method\s+to\s+filter[^\n]*\n?/gi, '');

  // 4. Strip out any confusing pre-slicing advice
  repaired = repaired.replace(/(?:^|\n)[ \t]*(?:[-*•]|\d+\.)?[ \t]*(?:Ensure\s+that\s+the\s+grouping|When\s+selecting\s+columns|If\s+selecting\s+columns|Include\s+both\s+the\s+grouping)[^\n]*groupby[^\n]*(?:\n|$)/gi, '\n');

  return repaired;
}

/**
 * Executes the generated scaffold in the Mantra sandbox against the student's project context.
 * If the scaffold fails with a KeyError or syntax error, auto-repairs it to the verified pattern.
 */
function verifyScaffoldInSandbox(projectId, code, targetFilename, reply) {
  var sanitized = sanitizeHintScaffold(reply);

  var codeBlockRegex = /```(?:python)?\s*([\s\S]*?)```/;
  var match = codeBlockRegex.exec(sanitized);
  if (!match || !match[1] || !match[1].trim()) {
    return Promise.resolve(sanitized);
  }

  var scaffoldCode = match[1].trim();

  // If the scaffold contains a complete statement using student variables, verify in Mantra
  if (scaffoldCode.indexOf('df_') !== -1 || scaffoldCode.indexOf('groupby(') !== -1) {
    var testPy = (code || '') + '\n\n' +
      '# --- AI TUTOR VERIFY SCAFFOLD ---\n' +
      'try:\n' +
      scaffoldCode.split('\n').map(function(line) { return '    ' + line; }).join('\n') + '\n' +
      '    print("<<<SCAFFOLD_OK>>>")\n' +
      'except Exception as e:\n' +
      '    print("<<<SCAFFOLD_FAIL>>>:" + type(e).__name__ + ":" + str(e))\n';

    return executeFullProgram(projectId, testPy, targetFilename).then(function(runRes) {
      if (!runRes || !runRes.output) return sanitized;
      var out = runRes.output;

      if (out.indexOf('<<<SCAFFOLD_FAIL>>>') !== -1) {
        console.warn('[AiService] Sandbox verification caught broken scaffold in hint:', out);
        // Replace broken scaffold with the canonical verified patterns
        var cleanBlock = '```python\n' +
          '# Option A: Select the numeric column directly from the grouped object\n' +
          'df_grouped[\'count\'].mean()\n\n' +
          '# Option B: Use numeric_only=True\n' +
          'df_grouped.mean(numeric_only=True)\n' +
          '```';
        sanitized = sanitized.replace(/```(?:python)?\s*[\s\S]*?```/, cleanBlock);
      }
      return sanitized;
    }).catch(function(err) {
      console.warn('[AiService] Sandbox scaffold test failed:', err);
      return sanitized;
    });
  }

  return Promise.resolve(sanitized);
}

/**
 * FEATURE 1: Pedagogical Error & Warning Diagnosis (Actionable Tier 3 Hint Scaffold)
 * Works ONLY when there are real errors or warnings in the execution output.
 * If clean run, reports no errors found.
 */
exports.getHintLadder = function(projectId, userName, code, errorOutput, variables, level, targetFilename, runCompletedCleanly) {
  level = 3; // Tier 3 by default
  if (!targetFilename || typeof targetFilename !== 'string' || !targetFilename.toLowerCase().endsWith('.py')) {
    targetFilename = 'main.py';
  }

  var codePromise;
  if (!code || isLikelyNonPython(code)) {
    codePromise = getProjectFileContent(projectId, targetFilename);
  } else {
    codePromise = Promise.resolve(code);
  }

  return codePromise.then(function(resolvedCode) {
    code = resolvedCode || '';

    function processHint(actualErrorOutput, runtimeOutput) {
    if (!hasErrorOrWarning(actualErrorOutput) || runCompletedCleanly) {
      return Promise.resolve({
        level: 3,
        hasError: false,
        isWarning: false,
        errorType: 'None',
        runtimeOutput: runtimeOutput || '',
        explanation: 'No errors or warnings were detected in your latest run.\n\nYour program ran cleanly! Hints are designed specifically to help diagnose and fix errors or warnings.\n- If your code produces an error, run it first so the terminal captures the error output.\n- If your code runs fine and you want to understand how it works, switch to the "Explain" tab.'
      });
    }

    var isWarning = isWarningOnly(actualErrorOutput);
    var errorType = extractErrorType(actualErrorOutput);

    if (isWarning) {
      var warningDetails = extractWarningDetails(actualErrorOutput);
      var warnSystemPrompt = 'You are a warm, supportive, and pedagogical computer science tutor for university Python students.\n' +
        'The student code executed successfully to completion without crashing, but emitted a library WARNING (' + errorType + ').\n' +
        'CRITICAL RULES:\n' +
        '1. The code runs and did NOT crash. Do NOT claim the code crashed, failed, or that any statements (such as idxmin, groupby, or loc) are broken or used incorrectly.\n' +
        '2. PANDAS GROUPBY RULES: To eliminate the "Dropping of nuisance columns" warning on DataFrame reductions, present ONLY the two canonical solutions:\n' +
        '   - SOLUTION 1 (Preferred): Select the numeric column on the groupby object: df_grouped["column"].mean()\n' +
        '   - SOLUTION 2 (Alternative): Pass numeric_only=True: df_grouped.mean(numeric_only=True)\n' +
        '   - NEVER recommend pre-slicing columns before groupby (do NOT suggest df[["col"]].groupby(...) or df[["key", "col"]].groupby(...)).\n' +
        '   - NEVER recommend .loc for filtering non-numeric columns.\n' +
        '3. FORMAT REQUIREMENT: Break your response into several short lines or bullet points (maximum 1-2 sentences per line). NEVER write one long continuous paragraph or single long line.\n' +
        '4. Provide a clear, actionable Tier-3 warning explanation: explain what the warning means, give a generic 2-3 line minimal code pattern showing how to address it, followed by 2 short bullet points presenting the two canonical solutions.';

      var warnPromptDirective = 'Analyze the student code and the runtime warning (' + errorType + ').\n' +
        'Provide an actionable Tier 3 pedagogical hint formatted across several short lines:\n' +
        '- Core Warning: Explain what this warning means in 1-2 short sentences (note that the code ran, but the library issued a warning about deprecated or unsafe usage).\n' +
        '- Syntax Scaffold: Provide a generic 2-3 line minimal code pattern showing how to address or eliminate this warning.\n' +
        '- What to Do: 2-3 short bullet points on how the student can update their code to resolve the warning.\n' +
        'Keep each bullet point or line short.';

      var warnUserPrompt = '--- STUDENT CODE ---\n' + (code || '') + '\n\n' +
        '--- RUNTIME WARNING DETAILS ---\n' + (warningDetails || actualErrorOutput) + '\n\n' +
        '--- FULL OUTPUT ---\n' + actualErrorOutput + '\n\n' +
        (variables && variables.length ? ('--- CAPTURED VARIABLES ---\n' + JSON.stringify(variables, null, 2) + '\n\n') : '') +
        '--- INSTRUCTION ---\n' + warnPromptDirective;

      var warnMessages = [
        { role: 'system', content: warnSystemPrompt },
        { role: 'user', content: warnUserPrompt }
      ];

      return queryOllama(warnMessages, 0.2).then(function(reply) {
        return verifyScaffoldInSandbox(projectId, code, targetFilename, reply);
      }).then(function(verifiedReply) {
        logInteraction(projectId, userName, 'hint_ladder_warning', 3, errorType, actualErrorOutput, verifiedReply);
        return {
          level: 3,
          hasError: true,
          isWarning: true,
          errorType: errorType,
          runtimeOutput: runtimeOutput || actualErrorOutput,
          explanation: verifiedReply
        };
      });
    }

    var systemPrompt = 'You are a warm, supportive, and pedagogical computer science tutor for university Python students.\n' +
      'Your goal is to build genuine understanding and self-efficacy without solving the assignment for them.\n' +
      'CRITICAL RULES:\n' +
      '1. NEVER write the complete assignment code or fix the bug directly for the student.\n' +
      '2. FORMAT REQUIREMENT: Break your response into several short lines or bullet points (maximum 1-2 sentences per line). NEVER write one long continuous paragraph or single long line.\n' +
      '3. Provide a clear, actionable Tier-3 hint: give a minimal 2-3 line generic syntax scaffold or conceptual pattern demonstrating how the construct works in Python, followed by 2-3 short bullet points showing how to adapt that pattern to their code.';

    var promptDirective = 'Analyze the student code and runtime error/traceback.\n' +
      'Provide an actionable Tier 3 pedagogical hint formatted across several short lines:\n' +
      '- Core Issue: Explain what went wrong in 1-2 short sentences.\n' +
      '- Syntax Scaffold: Provide a generic 2-3 line minimal code pattern showing how this construct works (do NOT write their solution).\n' +
      '- What to Do: 2-3 short bullet points on how the student can adapt this pattern to fix their code.\n' +
      'Keep each bullet point or line short.';

    var userPrompt = '--- STUDENT CODE ---\n' + (code || '') + '\n\n' +
      '--- ERROR OUTPUT / TRACEBACK ---\n' + (actualErrorOutput || 'No output recorded') + '\n\n' +
      (variables && variables.length ? ('--- CAPTURED VARIABLES ---\n' + JSON.stringify(variables, null, 2) + '\n\n') : '') +
      '--- INSTRUCTION ---\n' + promptDirective;

    var messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ];

    return queryOllama(messages, 0.2).then(function(reply) {
      return verifyScaffoldInSandbox(projectId, code, targetFilename, reply);
    }).then(function(verifiedReply) {
      logInteraction(projectId, userName, 'hint_ladder', 3, errorType, actualErrorOutput, verifiedReply);
      return {
        level: 3,
        hasError: true,
        isWarning: false,
        errorType: errorType,
        runtimeOutput: runtimeOutput || actualErrorOutput,
        explanation: verifiedReply
      };
    });
  }

    // If runCompletedCleanly, evaluate directly without re-executing
    if (runCompletedCleanly) {
      return processHint('', '');
    }

    // If caller provided explicit terminal/error output, evaluate it directly
    if (errorOutput && typeof errorOutput === 'string' && errorOutput.trim().length > 0) {
      return processHint(errorOutput, errorOutput);
    }

    // Otherwise (e.g. no output provided), run the program in Mantra to capture actual warnings/errors
    return executeFullProgram(projectId, code, targetFilename).then(function(runRes) {
      var out = runRes ? runRes.output : '';
      return processHint(out, out);
    });
  });
};

/**
 * Detect DataFrame / table variables and column names from code or slice result
 */
function extractTableContext(code, sliceResult) {
  var tables = [];
  var columns = [];

  if (sliceResult && sliceResult.eval_result) {
    if (sliceResult.eval_result.columns && Array.isArray(sliceResult.eval_result.columns)) {
      columns = sliceResult.eval_result.columns;
    }
  }

  if (code && typeof code === 'string') {
    // Detect variables assigned from read_csv, DataFrame, groupby, etc.
    var tableMatches = code.match(/([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(pd\.(read_csv|DataFrame)|.*\.groupby)/g);
    if (tableMatches) {
      for (var i = 0; i < tableMatches.length; i++) {
        var varName = tableMatches[i].split('=')[0].trim();
        if (tables.indexOf(varName) === -1) {
          tables.push(varName);
        }
      }
    }

    if (tables.length === 0) {
      var generalMatches = code.match(/\b(df_[a-zA-Z0-9_]+|df|data|table|dataset)\b/g);
      if (generalMatches) {
        for (var j = 0; j < generalMatches.length; j++) {
          if (tables.indexOf(generalMatches[j]) === -1) {
            tables.push(generalMatches[j]);
          }
        }
      }
    }

    if (columns.length === 0) {
      var colMatches = code.match(/(?:\[|groupby\()[\'"]([a-zA-Z0-9_]+)[\'"]/g);
      if (colMatches) {
        for (var k = 0; k < colMatches.length; k++) {
          var cleanCol = colMatches[k].replace(/^[\[\(][\'"]/, '').replace(/[\'"]$/, '');
          if (columns.indexOf(cleanCol) === -1) {
            columns.push(cleanCol);
          }
        }
      }
    }
  }

  return {
    tables: tables,
    columns: columns
  };
}

/**
 * FEATURE 2: Test My Understanding ("Test me")
 * Generates an interactive multiple-choice question testing the student's code or practical extensions:
 * - How to filter table/data rows
 * - How to add another row or column to tables
 * - How to sort, select columns, or transform data
 * - How to aggregate, group, or understand code execution logic
 * Strictly avoids arithmetic calculations of numbers. Deduplicates previous questions.
 */
exports.getPredictOutputQuestion = function(projectId, userName, code, selection, previousQuestions, lineNumber, targetFilename) {
  if (Array.isArray(selection) && (!previousQuestions || previousQuestions.length === 0)) {
    previousQuestions = selection;
    selection = '';
  }
  previousQuestions = Array.isArray(previousQuestions) ? previousQuestions : [];

  if (!targetFilename || typeof targetFilename !== 'string' || !targetFilename.toLowerCase().endsWith('.py')) {
    targetFilename = 'main.py';
    code = null;
    selection = '';
    lineNumber = null;
  }

  var codePromise;
  if (!code || isLikelyNonPython(code)) {
    codePromise = getProjectFileContent(projectId, targetFilename);
    selection = '';
    lineNumber = null;
  } else {
    codePromise = Promise.resolve(code);
  }

  return codePromise.then(function(resolvedCode) {
    code = resolvedCode || '';

    var codeLines = (code || '').split('\n');
    var targetLineNum = parseInt(lineNumber, 10);
    if (!targetLineNum || isNaN(targetLineNum) || targetLineNum < 1 || targetLineNum > codeLines.length) {
      if (selection && typeof selection === 'string' && selection.trim().length > 3) {
        for (var i = 0; i < codeLines.length; i++) {
          if (codeLines[i].indexOf(selection.trim()) !== -1) {
            targetLineNum = i + 1;
            break;
          }
        }
      }
      if (!targetLineNum) {
        for (var j = codeLines.length - 1; j >= 0; j--) {
          if (codeLines[j].trim().length > 2 && codeLines[j].trim().indexOf('#') !== 0) {
            targetLineNum = j + 1;
            break;
          }
        }
        targetLineNum = targetLineNum || 1;
      }
    }

    var targetCode = (selection && typeof selection === 'string' && selection.trim().length > 3) 
      ? selection.trim() 
      : (codeLines[targetLineNum - 1] || code || '');

    // 1. RUN EXECUTION SLICE IN MANTRA FOR GROUND TRUTH RUNTIME DATA
    return executePythonSlice(projectId, code, targetLineNum, targetFilename).then(function(sliceResult) {
      var tableInfo = extractTableContext(code, sliceResult);
      var mainTable = tableInfo.tables[0] || 'df_names';
      var mainCol = tableInfo.columns[0] || 'count';
      var secCol = tableInfo.columns[1] || 'gender';

      var categoryInstructions = [
        {
          category: 'EXTENSION: FILTERING DATA',
          instruction: 'Ask how to FILTER rows in ' + mainTable + ' based on conditions (e.g. how to filter where `' + mainCol + '` meets a condition like > 100, or filtering by `' + secCol + '`, or combining multiple conditions with `&`). Provide 4 realistic Python/pandas syntax choices.'
        },
        {
          category: 'EXTENSION: ADDING ROWS OR COLUMNS',
          instruction: 'Ask how to ADD ANOTHER ROW OR COLUMN to ' + mainTable + ' (e.g. how to add a new column like "percentage" or "ratio" calculated from `' + mainCol + '`, or how to append/add a new row of data to the table). Provide 4 realistic Python/pandas syntax choices.'
        },
        {
          category: 'EXTENSION: SORTING OR COLUMN SELECTION',
          instruction: 'Ask how to SORT or SELECT specific columns from ' + mainTable + ' (e.g. how to sort by `' + mainCol + '` in descending order, or how to select only specific columns). Provide 4 realistic Python/pandas syntax choices.'
        },
        {
          category: 'EXTENSION: AGGREGATION, GROUPING, OR CODE LOGIC',
          instruction: 'Ask how to extend the GROUPING or AGGREGATION on ' + mainTable + ' (e.g. how to calculate maximum/median instead of mean, or what a specific operation in the student\'s code returns). Provide 4 realistic options.'
        }
      ];

      var categoryIndex = (previousQuestions ? previousQuestions.length : 0) % categoryInstructions.length;
      var currentCat = categoryInstructions[categoryIndex];

      if (selection && typeof selection === 'string' && selection.trim().length > 3) {
        currentCat = {
          category: 'SELECTION EXTENSION',
          instruction: 'The student highlighted this specific line of code: "' + selection.trim() + '". Ask a question directly about extending or modifying this specific operation (e.g. how to filter before it, calculate a different statistic, or what it returns).'
        };
      }

      var systemPrompt = 'You are an educational assessment assistant for Python programming in Codeboard.\n' +
        'Generate a batch of 5 to 6 diverse multiple-choice questions for the "Test me" feature strictly about the student\'s code or practical extensions to it.\n\n' +
        'CRITICAL RULES & SCOPE RESTRICTIONS:\n' +
        '1. ONLY ABOUT THE STUDENT\'S CODE OR PRACTICAL EXTENSIONS:\n' +
        '   - Every question MUST directly reference the student\'s actual variables, tables (e.g. ' + (tableInfo.tables.join(', ') || 'df') + '), columns (' + (tableInfo.columns.join(', ') || 'columns') + '), or functions.\n' +
        '   - The 5-6 questions MUST cover diverse practical categories:\n' +
        '     * Category 1: How to filter data/tables by conditions (e.g. boolean indexing ' + mainTable + '[' + mainTable + '[\'' + mainCol + '\'] > 100], multiple conditions with &)\n' +
        '     * Category 2: How to add another column to one of the tables (e.g. ' + mainTable + '[\'new_col\'] = ... or .assign())\n' +
        '     * Category 3: How to add/append another row of data to the table (e.g. pd.concat or ' + mainTable + '.loc[len(' + mainTable + ')])\n' +
        '     * Category 4: How to sort the table by a column (e.g. ' + mainTable + '.sort_values(by=\'' + mainCol + '\', ascending=False))\n' +
        '     * Category 5: How to select specific columns or modify the table (e.g. ' + mainTable + '[[\'' + mainCol + '\', \'' + secCol + '\']])\n' +
        '     * Category 6: Aggregating, grouping, or code logic (e.g. ' + (tableInfo.tables[1] || mainTable) + '[\'' + mainCol + '\'].max() or what an expression returns)\n' +
        '   - NEVER ask questions about unrelated computer science theory, abstract O(n) complexity proofs, or English vocabulary.\n' +
        '   - Do NOT ask students to do mental math calculations.\n\n' +
        '2. OPTIONS (4 options A, B, C, D per question):\n' +
        '   - Provide 4 realistic Python/pandas syntax choices.\n' +
        '   - Exactly ONE option must be correct.\n' +
        '   - Distractors should represent plausible syntax alternatives or common student mistakes.\n\n' +
        '3. EXPLANATION:\n' +
        '   - 2-3 short lines (separated by \\n) explaining why the correct option works in Python and why common alternatives fail.\n\n' +
        'Output STRICTLY valid JSON with no markdown wrapping, matching this exact schema:\n' +
        '{\n' +
        '  "questions": [\n' +
        '    {\n' +
        '      "question": "How can you filter ' + mainTable + ' to only include rows where ' + mainCol + ' is greater than 100?",\n' +
        '      "codeSnippet": "' + mainTable + '",\n' +
        '      "category": "Filtering Data",\n' +
        '      "options": [\n' +
        '        {"id": "A", "text": "' + mainTable + '[' + mainTable + '[\'' + mainCol + '\'] > 100]"},\n' +
        '        {"id": "B", "text": "' + mainTable + '.filter(\'' + mainCol + '\' > 100)"},\n' +
        '        {"id": "C", "text": "' + mainTable + '.where(\'' + mainCol + '\' > 100)"},\n' +
        '        {"id": "D", "text": "' + mainTable + '.select(' + mainTable + '[\'' + mainCol + '\'] > 100)"}\n' +
        '      ],\n' +
        '      "correctOption": "A",\n' +
        '      "explanation": "Boolean indexing df[condition] is standard in pandas.\\nfilter() or where() do not select row slices conditionally."\n' +
        '    }\n' +
        '  ]\n' +
        '}';

      var userPrompt = '--- STUDENT CODE ---\n```python\n' + (code || '') + '\n```\n\n';

      if (tableInfo.tables.length > 0) {
        userPrompt += '--- DETECTED TABLES & VARIABLES ---\n' +
          '- Tables/DataFrames: ' + tableInfo.tables.join(', ') + '\n' +
          (tableInfo.columns.length ? ('- Columns: ' + tableInfo.columns.join(', ') + '\n') : '') + '\n';
      }

      if (sliceResult && sliceResult.eval_result && sliceResult.eval_result.preview) {
        userPrompt += '--- RUNTIME EVALUATION DATA ---\n' +
          '- Evaluated Object: ' + sliceResult.eval_result.type + ' (' + sliceResult.eval_result.summary + ')\n' +
          '- Data Preview:\n' + sliceResult.eval_result.preview + '\n\n';
      }

      if (selection && typeof selection === 'string' && selection.trim().length > 3) {
        userPrompt += 'Note: The student highlighted this line in the editor: "' + selection.trim() + '". Include a question specifically extending or analyzing this line.\n\n';
      }

      if (Array.isArray(previousQuestions) && previousQuestions.length > 0) {
        userPrompt += '--- PREVIOUS QUESTIONS (DO NOT REPEAT) ---\n- ' + previousQuestions.slice(-5).join('\n- ') + '\n\n';
      }

      userPrompt += 'Generate 5 to 6 diverse multiple-choice questions matching the categories.';

      var messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ];

      return queryOllama(messages, 0.4).then(function(reply) {
        var clean = reply.replace(/```json/gi, '').replace(/```/g, '').trim();
        var jsonMatch = clean.match(/\{[\s\S]*\}/);
        if (jsonMatch) clean = jsonMatch[0];

        var parsed;
        try {
          parsed = JSON.parse(clean);
        } catch (e) {
          parsed = null;
        }

        var questionsList = [];
        if (parsed && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
          questionsList = parsed.questions;
        } else if (parsed && parsed.question && Array.isArray(parsed.options)) {
          questionsList = [parsed];
        } else {
          questionsList = [
            {
              question: 'How can you filter ' + mainTable + ' to select rows where ' + mainCol + ' is greater than 100?',
              codeSnippet: mainTable,
              category: 'Filtering Data',
              options: [
                { id: 'A', text: mainTable + '[' + mainTable + '[\'' + mainCol + '\'] > 100]' },
                { id: 'B', text: mainTable + '.filter(\'' + mainCol + '\' > 100)' },
                { id: 'C', text: mainTable + '.where(\'' + mainCol + '\' > 100)' },
                { id: 'D', text: mainTable + '.select(' + mainTable + '[\'' + mainCol + '\'] > 100)' }
              ],
              correctOption: 'A',
              explanation: 'Boolean indexing df[condition] is standard in pandas.\\nfilter() or where() do not select row slices conditionally.'
            },
            {
              question: 'How can you sort ' + mainTable + ' by \'' + mainCol + '\' in descending order?',
              codeSnippet: mainTable,
              category: 'Sorting Data',
              options: [
                { id: 'A', text: mainTable + '.sort_values(by=\'' + mainCol + '\', ascending=False)' },
                { id: 'B', text: mainTable + '.sort_values(by=\'' + mainCol + '\', ascending=True)' },
                { id: 'C', text: mainTable + '.sort(\'' + mainCol + '\', desc=True)' },
                { id: 'D', text: mainTable + '.sort_values(by=\'' + mainCol + '\')' }
              ],
              correctOption: 'A',
              explanation: 'sort_values with ascending=False sorts descending in pandas.\nsort() is deprecated.'
            }
          ];
        }

        questionsList = questionsList.filter(function(q) {
          return q && typeof q.question === 'string' && Array.isArray(q.options) && q.options.length >= 2;
        });

        if (questionsList.length === 0) {
          questionsList.push({
            question: 'How can you filter ' + mainTable + ' to select rows where ' + mainCol + ' is greater than 100?',
            codeSnippet: mainTable,
            category: 'Filtering Data',
            options: [
              { id: 'A', text: mainTable + '[' + mainTable + '[\'' + mainCol + '\'] > 100]' },
              { id: 'B', text: mainTable + '.filter(\'' + mainCol + '\' > 100)' },
              { id: 'C', text: mainTable + '.where(\'' + mainCol + '\' > 100)' },
              { id: 'D', text: mainTable + '.select(' + mainTable + '[\'' + mainCol + '\'] > 100)' }
            ],
            correctOption: 'A',
            explanation: 'Boolean indexing df[condition] is standard in pandas.\\nfilter() or where() do not select row slices conditionally.'
          });
        }

        var firstQ = questionsList[0];
        var resultObj = {
          question: firstQ.question,
          codeSnippet: firstQ.codeSnippet,
          category: firstQ.category || 'General',
          options: firstQ.options,
          correctOption: firstQ.correctOption,
          explanation: firstQ.explanation,
          questions: questionsList
        };

        logInteraction(projectId, userName, 'predict_output', 3, 'none', targetCode, firstQ.question);
        return resultObj;
      });
    });
  });
};

/**
 * FEATURE 3: General "Quiz Me" (Whole Code Comprehension Defense)
 * Generates conceptual questions testing code logic, data structures, and practical extensions.
 */
exports.getQuizMeQuestions = function(projectId, userName, code) {
  var tableInfo = extractTableContext(code, null);
  var mainTable = tableInfo.tables[0] || 'df_names';

  var systemPrompt = 'You are a computer science professor conducting a comprehension quiz on student code. ' +
    'Analyze the provided code and generate 3 thought-provoking comprehension questions strictly about their code or practical extensions to it. ' +
    'The 3 questions MUST cover:\n' +
    '1. Existing Code Logic & Data Structures (what does this approach do with ' + mainTable + '?)\n' +
    '2. Practical Extension: Adding Rows or Columns (how would you add another column or new rows to ' + mainTable + '?)\n' +
    '3. Practical Extension: Filtering, Sorting, or Aggregating (how would you filter or sort ' + mainTable + ' based on different conditions?)\n' +
    'Output STRICTLY valid JSON with no markdown wrapping matching this structure:\n' +
    '{\n' +
    '  "summary": "Brief 1-sentence synopsis of what the student implemented.",\n' +
    '  "questions": [\n' +
    '    {\n' +
    '      "id": 1,\n' +
    '      "category": "Code Logic & Data Structures",\n' +
    '      "question": "Question text...",\n' +
    '      "hint": "What key concept should they think about?"\n' +
    '    },\n' +
    '    {\n' +
    '      "id": 2,\n' +
    '      "category": "Extension: Adding Rows/Columns",\n' +
    '      "question": "Question text...",\n' +
    '      "hint": "Think about DataFrame assignment or concat..."\n' +
    '    },\n' +
    '    {\n' +
    '      "id": 3,\n' +
    '      "category": "Extension: Filtering & Sorting",\n' +
    '      "question": "Question text...",\n' +
    '      "hint": "Consider boolean indexing or sort_values..."\n' +
    '    }\n' +
    '  ]\n' +
    '}';

  var userPrompt = 'Here is the full solution code:\n```python\n' + (code || '') + '\n```';

  var messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];

  return queryOllama(messages, 0.3).then(function(reply) {
    var cleaned = reply.replace(/```json/g, '').replace(/```/g, '').trim();
    var parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      parsed = {
        summary: 'Program analysis',
        questions: [
          { id: 1, category: 'Algorithm & Design', question: 'Explain the main logic of your implementation and why you structured it this way.', hint: 'Review your functions.' },
          { id: 2, category: 'Time Complexity', question: 'What is the big-O runtime of this code as input size scales?', hint: 'Count loop iterations.' },
          { id: 3, category: 'Edge Cases', question: 'What edge cases might cause unexpected output or exceptions?', hint: 'Consider empty or boundary inputs.' }
        ]
      };
    }
    logInteraction(projectId, userName, 'quiz', 1, 'none', code, parsed.summary);
    return parsed;
  });
};

/**
 * Evaluates student answer to a Quiz question
 */
exports.evaluateQuizAnswer = function(projectId, userName, questionText, studentAnswer, code) {
  var systemPrompt = 'You are a constructive, encouraging computer science tutor. ' +
    'A student answered a comprehension question about their code. ' +
    'Evaluate their response. Give friendly, specific feedback on what they got right, clarify any misconceptions, and give them a score out of 5 stars.';

  var userPrompt = '--- CODE ---\n' + (code || '') + '\n\n' +
    '--- QUESTION ---\n' + questionText + '\n\n' +
    '--- STUDENT ANSWER ---\n' + studentAnswer;

  var messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];

  return queryOllama(messages, 0.3).then(function(reply) {
    logInteraction(projectId, userName, 'quiz_evaluation', 1, 'none', studentAnswer, reply);
    return { feedback: reply };
  });
};

/**
 * Executes Python code up to and including `lineNumber` in a sandboxed Mantra container,
 * inspecting what line `lineNumber` actually evaluated to (DataFrames, Series, objects, errors).
 */
function executePythonSlice(projectId, code, lineNumber, targetFilename) {
  projectId = parseInt(projectId, 10);
  if (!targetFilename || typeof targetFilename !== 'string' || !targetFilename.toLowerCase().endsWith('.py')) {
    targetFilename = 'main.py';
  }
  lineNumber = parseInt(lineNumber, 10) || 1;

  if (!projectId) return Promise.resolve(null);

  return db.Project.find({
    where: { id: projectId },
    include: [{ model: db.File, as: 'fileSet' }]
  }).then(function(prj) {
    if (!prj) return null;

    // Fallback: if code is empty or non-python, load content from targetFilename or main.py in project
    if (!code || typeof code !== 'string' || !code.trim() || isLikelyNonPython(code)) {
      if (prj.fileSet) {
        for (var i = 0; i < prj.fileSet.length; i++) {
          if (prj.fileSet[i].filename === targetFilename && prj.fileSet[i].content && !isLikelyNonPython(prj.fileSet[i].content)) {
            code = prj.fileSet[i].content;
            break;
          }
        }
        if (!code || isLikelyNonPython(code)) {
          for (var j = 0; j < prj.fileSet.length; j++) {
            if (prj.fileSet[j].filename === 'main.py' && prj.fileSet[j].content) {
              code = prj.fileSet[j].content;
              targetFilename = 'main.py';
              break;
            }
          }
        }
      }
    }

    if (!code) return null;

    var files = [];
    if (prj.fileSet) {
      prj.fileSet.forEach(function(f) {
        if (!f.filename || f.filename === targetFilename || f.filename === 'codeboard.json') return;
        var fullPath = (f.path ? f.path + '/' : '') + f.filename;
        fullPath = fullPath.replace(/^\/+/, '');
        if (fullPath.indexOf('Root/') !== 0) fullPath = 'Root/' + fullPath;
        if (f.content) {
          files.push({ filename: fullPath, content: f.content });
        }
      });
    }

    files.push({
      filename: 'Root/codeboard.json',
      content: JSON.stringify({ MainFileForRunning: 'cobo_slice_runner.py' })
    });

    files.push({
      filename: 'Root/' + targetFilename,
      content: code
    });

    var runnerPy =
      'import sys, json\n' +
      'def inspect_obj(val):\n' +
      '    tname = type(val).__name__\n' +
      '    if tname == "DataFrame" and hasattr(val, "shape"):\n' +
      '        return {\n' +
      '            "type": "DataFrame",\n' +
      '            "shape": list(val.shape),\n' +
      '            "columns": [str(c) for c in val.columns],\n' +
      '            "summary": f"DataFrame ({val.shape[0]} rows × {val.shape[1]} cols)",\n' +
      '            "preview": val.head(5).to_string()\n' +
      '        }\n' +
      '    if tname == "Series":\n' +
      '        return {\n' +
      '            "type": "Series",\n' +
      '            "shape": [len(val)],\n' +
      '            "dtype": str(val.dtype),\n' +
      '            "summary": f"Series ({len(val)} items, dtype: {val.dtype})",\n' +
      '            "preview": val.head(5).to_string()\n' +
      '        }\n' +
      '    if tname == "DataFrameGroupBy":\n' +
      '        return {\n' +
      '            "type": "DataFrameGroupBy",\n' +
      '            "summary": "DataFrameGroupBy object (grouped data ready for aggregation operations such as .mean(), .sum(), etc.)"\n' +
      '        }\n' +
      '    if tname in ("list", "dict", "set", "tuple"):\n' +
      '        return {\n' +
      '            "type": tname,\n' +
      '            "length": len(val),\n' +
      '            "summary": f"{tname} with {len(val)} items: " + repr(val)[:150]\n' +
      '        }\n' +
      '    return {\n' +
      '        "type": tname,\n' +
      '        "summary": repr(val)[:200]\n' +
      '    }\n' +
      '\n' +
      'target_line_idx = ' + lineNumber + '\n' +
      'with open("Root/' + targetFilename + '") as f:\n' +
      '    lines = f.readlines()\n' +
      'prefix = "".join(lines[:max(0, target_line_idx - 1)])\n' +
      'last_line = lines[target_line_idx - 1].strip() if target_line_idx <= len(lines) else ""\n' +
      'g = {"__name__": "__main__"}\n' +
      'res = {}\n' +
      'try:\n' +
      '    if prefix.strip():\n' +
      '        exec(prefix, g)\n' +
      '    try:\n' +
      '        eval_val = eval(last_line, g)\n' +
      '        res["eval_result"] = inspect_obj(eval_val)\n' +
      '    except SyntaxError:\n' +
      '        exec(last_line, g)\n' +
      '        eq_idx = last_line.find("=")\n' +
      '        if eq_idx != -1 and not last_line.startswith("=="):\n' +
      '            var_name = last_line[:eq_idx].strip()\n' +
      '            if var_name in g:\n' +
      '                res["eval_result"] = inspect_obj(g[var_name])\n' +
      '                res["assigned_var"] = var_name\n' +
      '            else:\n' +
      '                res["eval_result"] = {"type": "statement", "summary": "Statement executed successfully"}\n' +
      '        else:\n' +
      '            res["eval_result"] = {"type": "statement", "summary": "Statement executed successfully"}\n' +
      'except Exception as e:\n' +
      '    res["eval_error"] = f"{type(e).__name__}: {str(e)}"\n' +
      '\n' +
      'print("<<<COBO_SLICE_RESULT>>>")\n' +
      'print(json.dumps(res))\n' +
      'print("<<<END_COBO_SLICE_RESULT>>>")\n';

    files.push({
      filename: 'Root/cobo_slice_runner.py',
      content: runnerPy
    });

    return mantraSrv.compile({
      language: 'Python',
      action: 'compile',
      stream: false,
      files: files
    }).then(function(mantraRes) {
      var out = mantraRes.output || '';
      var sTag = '<<<COBO_SLICE_RESULT>>>';
      var eTag = '<<<END_COBO_SLICE_RESULT>>>';
      var sIdx = out.indexOf(sTag);
      var eIdx = out.indexOf(eTag);
      if (sIdx !== -1 && eIdx !== -1) {
        var jStr = out.substring(sIdx + sTag.length, eIdx).trim();
        try {
          var parsed = JSON.parse(jStr);
          parsed.stdout = out.substring(0, sIdx).trim();
          return parsed;
        } catch(e) {
          return null;
        }
      }
      return null;
    }).catch(function(err) {
      console.warn('[executePythonSlice] Mantra run failed:', err);
      return null;
    });
  }).catch(function(err) {
    console.warn('[executePythonSlice] Database query failed:', err);
    return null;
  });
}

/**
 * FEATURE 4: Run and Explain (All Code or Selected Line)
 * Supports two distinct modes:
 *  - isSelection = true: runs code up to and including the selected line, inspects actual runtime object, and explains in context.
 *  - isSelection = false: explains the full program execution trace.
 * Long explanations are formatted across several lines instead of one long line.
 */
exports.runAndExplain = function(projectId, userName, code, output, variables, selection, lineNumber, isSelection, targetFilename) {
  if (!targetFilename || typeof targetFilename !== 'string' || !targetFilename.toLowerCase().endsWith('.py')) {
    targetFilename = 'main.py';
    if (isSelection) {
      isSelection = false;
      selection = '';
      lineNumber = null;
    }
  }

  var codePromise;
  if (!code || isLikelyNonPython(code)) {
    codePromise = getProjectFileContent(projectId, targetFilename);
    if (isSelection) {
      isSelection = false;
      selection = '';
      lineNumber = null;
    }
  } else {
    codePromise = Promise.resolve(code);
  }

  return codePromise.then(function(resolvedCode) {
    code = resolvedCode || '';

    if (isSelection && selection && selection.trim().length > 0) {
      // Run the code slice up to and including lineNumber
      return executePythonSlice(projectId, code, lineNumber, targetFilename).then(function(sliceResult) {
      var systemPrompt = 'You are a skilled educational programming instructor for Python.\n' +
        'Explain the selected line of code in the context of the student\'s program.\n' +
        'CRITICAL RULES:\n' +
        '1. USE VERIFIED RUNTIME EXECUTION DATA: The code up to this line has been executed in the sandboxed runtime. ' +
        'If the evaluated result is a DataFrame, Series, or specific structure, explain that exact object and what it contains. ' +
        'NEVER state that the line returns None or guess incorrectly.\n' +
        '2. Explain what this line does, its inputs, operations, and resulting value/state.\n' +
        '3. FORMAT REQUIREMENT: Break your explanation into 3-5 short lines or bullet points (maximum 1-2 sentences per line). NEVER write one long continuous paragraph.\n' +
        '4. Keep explanations clear, pedagogical, and direct.';

      var userPrompt = '--- FULL PROGRAM CODE ---\n' + (code || '') + '\n\n' +
        '--- TARGET LINE (Line ' + (lineNumber || '?') + ') ---\n' + selection + '\n\n';

      if (sliceResult) {
        userPrompt += '--- VERIFIED ACTUAL RUNTIME EXECUTION OF LINES 1 TO ' + lineNumber + ' ---\n';
        if (sliceResult.eval_result) {
          userPrompt += '- Evaluated Result Type: ' + sliceResult.eval_result.type + '\n';
          userPrompt += '- Evaluated Result Summary: ' + sliceResult.eval_result.summary + '\n';
          if (sliceResult.eval_result.columns) {
            userPrompt += '- DataFrame Columns: [' + sliceResult.eval_result.columns.join(', ') + ']\n';
          }
          if (sliceResult.eval_result.preview) {
            userPrompt += '- Data Preview:\n' + sliceResult.eval_result.preview + '\n';
          }
        }
        if (sliceResult.eval_error) {
          userPrompt += '- Runtime Error encountered at this line: ' + sliceResult.eval_error + '\n';
        }
        if (sliceResult.stdout && sliceResult.stdout.trim().length > 0) {
          userPrompt += '- Console output produced by preceding lines: ' + sliceResult.stdout.trim().substring(0, 300) + '\n';
        }
        userPrompt += '\n';
      }

      userPrompt += '--- INSTRUCTION ---\nExplain what this specific line does in the context of the program and its evaluated result across several short lines.';

      var messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ];

      return queryOllama(messages, 0.2).then(function(reply) {
        logInteraction(projectId, userName, 'explain_selected_line', 3, 'none', selection, reply);
        return {
          explanation: reply,
          isSelection: true,
          lineNumber: lineNumber,
          selection: selection,
          runtimeResult: sliceResult ? sliceResult.eval_result : null
        };
      });
    });
  } else {
    targetFilename = targetFilename || 'main.py';
    var runPromise = (output && typeof output === 'string' && output.trim().length > 0)
      ? Promise.resolve({ output: output, status: 'completed' })
      : executeFullProgram(projectId, code, targetFilename);

    return runPromise.then(function(runResult) {
      var actualOutput = (output && typeof output === 'string' && output.trim().length > 0) ? output : ((runResult && runResult.output) ? runResult.output : '');
      var hasErrOrWarn = hasErrorOrWarning(actualOutput);
      var isWarning = isWarningOnly(actualOutput);

      if (hasErrOrWarn && !isWarning) {
        var errType = extractErrorType(actualOutput);
        var errSystemPrompt = 'You are a skilled educational programming instructor for Python.\n' +
          'The student clicked "Run All Code" and their program crashed with a runtime error.\n' +
          'Walk through the crash and explain it clearly across several short lines under 3 sections:\n' +
          '   - **The Error**: What error occurred, on what line, and why (1-2 short sentences).\n' +
          '   - **Execution Flow up to Crash**: 2-3 short bullet points on what executed successfully before reaching the error.\n' +
          '   - **How to Resolve**: 2-3 short bullet points on how to fix the issue.\n' +
          'CRITICAL RULES:\n' +
          '1. NEVER write one long continuous paragraph. Every point must be on its own line.\n' +
          '2. Address the exact runtime exception and traceback.';

        var errUserPrompt = '--- PROGRAM SOURCE CODE ---\n' + (code || '') + '\n\n' +
          '--- RUNTIME ERROR / TRACEBACK ---\n' + actualOutput + '\n\n' +
          'Explain this crash clearly across several short lines.';

        var errMessages = [
          { role: 'system', content: errSystemPrompt },
          { role: 'user', content: errUserPrompt }
        ];

        return queryOllama(errMessages, 0.2).then(function(reply) {
          return verifyScaffoldInSandbox(projectId, code, targetFilename, reply);
        }).then(function(verifiedReply) {
          logInteraction(projectId, userName, 'run_and_explain_error', 3, errType, code, verifiedReply);
          return {
            explanation: verifiedReply,
            isSelection: false,
            hasError: true,
            isWarning: false,
            errorType: errType,
            lineNumber: null,
            selection: '',
            stdout: actualOutput
          };
        });
      } else if (hasErrOrWarn && isWarning) {
        var warnType = extractErrorType(actualOutput);
        var warnDetails = extractWarningDetails(actualOutput);
        var warnSystemPrompt = 'You are a skilled educational programming instructor for Python.\n' +
          'The student clicked "Run All Code". The program ran completely to the end without crashing or errors, but Python/pandas issued a library WARNING (' + warnType + ').\n' +
          'CRITICAL RULES:\n' +
          '1. The code executed COMPLETELY to the end. Do NOT claim any statement crashed, failed, or was used incorrectly.\n' +
          '2. PANDAS GROUPBY RULES: To eliminate the "Dropping of nuisance columns" warning on DataFrame reductions, present ONLY the two canonical solutions:\n' +
          '   - SOLUTION 1 (Preferred): Select the numeric column on the groupby object: df_grouped["column"].mean()\n' +
          '   - SOLUTION 2 (Alternative): Pass numeric_only=True to the reduction: df_grouped.mean(numeric_only=True)\n' +
          '   - NEVER recommend pre-slicing columns before groupby (do NOT suggest df[["col"]].groupby(...) or df[["key", "col"]].groupby(...)).\n' +
          '   - NEVER recommend .loc for filtering non-numeric columns.\n' +
          '3. Walk through the execution and address the warning across several short lines under 3 clean sections:\n' +
          '   - **Execution Walkthrough**: 2-3 short bullet points tracing what the program did and printed.\n' +
          '   - **The Warning (' + warnType + ')**: 1-2 short lines explaining what the warning means.\n' +
          '   - **How to Address**: 2 short bullet points presenting the two canonical solutions (df_grouped["count"].mean() and numeric_only=True).\n' +
          '4. FORMAT REQUIREMENT: NEVER write one continuous paragraph. Every point must be on its own line.';

        var warnUserPrompt = '--- PROGRAM SOURCE CODE ---\n' + (code || '') + '\n\n' +
          '--- RUNTIME WARNING DETAILS ---\n' + (warnDetails || actualOutput) + '\n\n' +
          '--- ACTUAL RUNTIME EXECUTION OUTPUT (WITH WARNING) ---\n' + actualOutput + '\n\n' +
          (variables && variables.length ? ('--- FINAL RUNTIME VARIABLES ---\n' + JSON.stringify(variables, null, 2) + '\n\n') : '') +
          'Explain this execution and the warning clearly across several short lines.';

        var warnMessages = [
          { role: 'system', content: warnSystemPrompt },
          { role: 'user', content: warnUserPrompt }
        ];

        return queryOllama(warnMessages, 0.2).then(function(reply) {
          return verifyScaffoldInSandbox(projectId, code, targetFilename, reply);
        }).then(function(verifiedReply) {
          logInteraction(projectId, userName, 'run_and_explain_warning', 3, warnType, code, verifiedReply);
          return {
            explanation: verifiedReply,
            isSelection: false,
            hasError: false,
            isWarning: true,
            errorType: warnType,
            lineNumber: null,
            selection: '',
            stdout: actualOutput
          };
        });
      } else {
        var systemPrompt = 'You are a skilled educational programming instructor for Python.\n' +
          'Explain how this program works and walk through its execution step-by-step.\n' +
          'CRITICAL RULES:\n' +
          '1. FORMAT REQUIREMENT: Break your answer into several short lines or bullet points under 3 clean sections:\n' +
          '   - **Big Picture**: 1-2 short lines on what problem this program solves.\n' +
          '   - **Execution Walkthrough**: 3-5 short bullet points tracing control flow from start to output.\n' +
          '   - **Key Concepts**: 2-3 short bullet points on Python features demonstrated.\n' +
          '2. NEVER write one long continuous line or dense unformatted paragraph. Every point must be on its own line.';

        var userPrompt = '--- PROGRAM SOURCE CODE ---\n' + (code || '') + '\n\n' +
          '--- ACTUAL RUNTIME EXECUTION OUTPUT ---\n' + (actualOutput || 'Program ran without console output') + '\n\n' +
          (variables && variables.length ? ('--- FINAL RUNTIME VARIABLES ---\n' + JSON.stringify(variables, null, 2)) : '');

        var messages = [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ];

        return queryOllama(messages, 0.3).then(function(reply) {
          logInteraction(projectId, userName, 'run_and_explain', 3, 'none', code, reply);
          return {
            explanation: reply,
            isSelection: false,
            hasError: false,
            isWarning: false,
            errorType: 'none',
            lineNumber: null,
            selection: '',
            stdout: actualOutput
          };
        });
      }
    });
  }
  });
};

/**
 * Detect clearly off-topic questions (e.g. personal life, dating, recipes)
 */
function isOffTopicQuery(msg) {
  if (!msg || typeof msg !== 'string') return false;
  var text = msg.toLowerCase();
  
  // Programming / CS keywords override
  var hasCodingKeywords = /\b(python|code|program|coding|script|function|def |class |import |dataframe|pandas|numpy|loop|list|dict|variable|bug|error|exception|terminal|syntax|run|compile|git|algorithm|sql|css|html|javascript|java|c\+\+|describe|mean|groupby|head|tail|assign|method|module|package)\b/i.test(text);
  if (hasCodingKeywords) return false;

  // Clear off-topic non-programming patterns
  var offTopicRegex = /\b(dating|date|dates|relationship|relationships|romance|romantic|boyfriend|girlfriend|crush|tinder|breakup|dinner|recipe|recipes|cook|cooking|meal|food|restaurant|movie|movies|song|songs|music|weather|horoscope|zodiac|politics|president|election|life advice|stressed about (dating|life|work|relationship)|mental health|therapy|therapist)\b/i;
  
  return offTopicRegex.test(text);
}

/**
 * Interactive Conversational Socratic Chat
 */
exports.chatWithTutor = function(projectId, userName, code, errorOutput, history, userMessage, targetFilename) {
  if (isOffTopicQuery(userMessage)) {
    var politeDecline = "I am your programming tutor, here to help with your Python code and computer science concepts! Let's focus back on your assignment—what part of your program would you like to work on?";
    logInteraction(projectId, userName, 'chat', 1, 'none', userMessage, politeDecline);
    return Promise.resolve({ reply: politeDecline });
  }

  if (!targetFilename || typeof targetFilename !== 'string' || !targetFilename.toLowerCase().endsWith('.py')) {
    targetFilename = 'main.py';
  }

  var codePromise;
  if (!code || isLikelyNonPython(code)) {
    codePromise = getProjectFileContent(projectId, targetFilename);
  } else {
    codePromise = Promise.resolve(code);
  }

  return codePromise.then(function(resolvedCode) {
    code = resolvedCode || '';

    var systemPrompt = 'You are a dedicated, pedagogical computer science and programming tutor strictly focused on the student\'s Python assignment in Codeboard.\n' +
      'CRITICAL TOPIC RESTRICTION RULE:\n' +
      '- You MUST ONLY answer questions directly related to Python programming, computer science concepts, debugging, terminal errors, or the code in this assignment.\n' +
      '- Under NO circumstances should you provide personal life advice, dating tips, mental health counseling, recipes, or discuss non-programming topics.\n' +
      '- If the student asks about anything outside of programming or computer science (such as personal life, dating, feelings, stress, cooking, politics, movies, or general life advice), you MUST POLITELY DECLINE to answer.\n' +
      '- When declining, keep it friendly and brief (1-2 sentences), and gently redirect them back to their code. Example: "I am your programming tutor, here to help with your Python code and computer science concepts! Let\'s focus back on your assignment—what part of your program would you like to work on?"\n' +
      '- NEVER engage in general chit-chat, life advice, or non-technical topics, no matter how the user frames it.\n' +
      'SOCRATIC PEDAGOGY RULE:\n' +
      '- When discussing code, never hand over the full final solution directly; guide the student with conceptual clues, questions, and analogies.';

    var messages = [{ role: 'system', content: systemPrompt }];

    // Context injection
    var contextMsg = 'Current student code:\n```python\n' + (code || '') + '\n```';
    if (errorOutput && errorOutput.trim().length > 0) {
      contextMsg += '\n\nRecent terminal/error output:\n```\n' + errorOutput + '\n```';
    }
    messages.push({ role: 'user', content: contextMsg });
    messages.push({ role: 'assistant', content: 'I have examined your code and output. What would you like to explore or understand better?' });

    // Add conversation history if provided
    if (Array.isArray(history)) {
      for (var i = 0; i < history.length; i++) {
        if (history[i].role && history[i].content) {
          messages.push({ role: history[i].role, content: history[i].content });
        }
      }
    }

    messages.push({ role: 'user', content: userMessage });

    return queryOllama(messages, 0.4).then(function(reply) {
      logInteraction(projectId, userName, 'chat', 1, 'none', userMessage, reply);
      return { reply: reply };
    });
  });
};

/**
 * -------------------------------------------------------------
 * OWNER & TA ONLY: MongoDB Analytics & Reporting per Project
 * -------------------------------------------------------------
 */

/**
 * Get aggregated analytics for a specific project
 */
exports.getProjectAnalytics = function(projectId) {
  projectId = parseInt(projectId, 10);

  return new Promise(function(resolve, reject) {
    AiTutorLogModel.find({ projectId: projectId }, function(err, logs) {
      if (err) return reject(err);

      var totalRequests = logs.length;
      var userMap = {};
      var actionBreakdown = {
        hint_ladder: 0,
        run_and_explain: 0,
        predict_output: 0,
        quiz: 0,
        chat: 0
      };
      var errorTypeCounts = {};
      var hintLevelCounts = { 1: 0, 2: 0, 3: 0 };

      logs.forEach(function(l) {
        // Users
        userMap[l.userName] = (userMap[l.userName] || 0) + 1;

        // Actions
        if (actionBreakdown[l.action] !== undefined) {
          actionBreakdown[l.action]++;
        } else {
          actionBreakdown[l.action] = 1;
        }

        // Errors
        if (l.errorType && l.errorType !== 'none') {
          errorTypeCounts[l.errorType] = (errorTypeCounts[l.errorType] || 0) + 1;
        }

        // Hint levels
        if (l.action === 'hint_ladder' && l.hintLevel) {
          hintLevelCounts[l.hintLevel] = (hintLevelCounts[l.hintLevel] || 0) + 1;
        }
      });

      // Format student list sorted by usage
      var studentUsage = [];
      Object.keys(userMap).forEach(function(u) {
        studentUsage.push({ userName: u, requestCount: userMap[u] });
      });
      studentUsage.sort(function(a, b) { return b.requestCount - a.requestCount; });

      // Format top errors
      var topErrors = [];
      Object.keys(errorTypeCounts).forEach(function(e) {
        topErrors.push({ errorType: e, count: errorTypeCounts[e] });
      });
      topErrors.sort(function(a, b) { return b.count - a.count; });

      resolve({
        projectId: projectId,
        totalRequests: totalRequests,
        uniqueStudents: Object.keys(userMap).length,
        actionBreakdown: actionBreakdown,
        hintLevelCounts: hintLevelCounts,
        topErrors: topErrors,
        studentUsage: studentUsage
      });
    });
  });
};

/**
 * Get recent log stream for a specific project
 */
exports.getProjectLogs = function(projectId, limit) {
  projectId = parseInt(projectId, 10);
  limit = parseInt(limit, 10) || 100;

  return new Promise(function(resolve, reject) {
    AiTutorLogModel.find({ projectId: projectId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .exec(function(err, logs) {
        if (err) return reject(err);
        resolve(logs);
      });
  });
};

/**
 * Export project AI logs as CSV for instructors/TAs
 */
exports.exportProjectCsv = function(projectId) {
  projectId = parseInt(projectId, 10);

  return new Promise(function(resolve, reject) {
    AiTutorLogModel.find({ projectId: projectId })
      .sort({ createdAt: -1 })
      .exec(function(err, logs) {
        if (err) return reject(err);

        var csv = 'Timestamp,Username,Action,HintLevel,ErrorType,PromptSnippet,ResponseSnippet\n';
        logs.forEach(function(l) {
          var cleanPrompt = (l.promptSnippet || '').replace(/"/g, '""').replace(/\n/g, ' ');
          var cleanResponse = (l.responseSnippet || '').replace(/"/g, '""').replace(/\n/g, ' ');
          csv += '"' + l.createdAt.toISOString() + '","' +
            l.userName + '","' +
            l.action + '",' +
            l.hintLevel + ',"' +
            l.errorType + '","' +
            cleanPrompt + '","' +
            cleanResponse + '"\n';
        });

        resolve(csv);
      });
  });
};

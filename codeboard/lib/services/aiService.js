'use strict';

var http = require('http');
var fs = require('fs');
var config = require('../config/config');
var mongoose = require('mongoose');
var mantraSrv = require('./mantraSrv.js');
var projectSrv = require('./projectSrv.js');
var db = require('../models');

// Configuration
var AI_PROVIDER = process.env.AI_PROVIDER || 'ollama'; // 'ollama' or 'codex'
var CODEX_HOST = process.env.CODEX_HOST || null;
var CODEX_PORT = parseInt(process.env.CODEX_PORT || '11435', 10);
var OLLAMA_HOST = process.env.OLLAMA_HOST || 'codeboard-ollama';
var OLLAMA_PORT = parseInt(process.env.OLLAMA_PORT || '11434', 10);
var AI_MODEL = process.env.AI_MODEL || 'qwen2.5-coder:7b';
var AI_HEBREW_MODEL = process.env.AI_HEBREW_MODEL || 'aya-expanse:8b';
var resolvedOllamaHost = null;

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
  if (/^data:image\/(png|jpeg);base64,/i.test(trimmed)) {
    return true;
  }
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
 * Loads project python file (defaults to targetFilename or main.py) from the database.
 * Strictly filters out hidden files and files inside hidden folders so students cannot read hidden test/solution files via AI.
 */
function getProjectFileContent(projectId, filename) {
  filename = (filename && filename.toLowerCase().endsWith('.py')) ? filename : 'main.py';
  return db.Project.find({
    where: { id: parseInt(projectId, 10) },
    include: [{ model: db.File, as: 'fileSet' }]
  }).then(function(prj) {
    if (!prj || !prj.fileSet) return '';
    var visibleFiles = projectSrv.partitionFilesByVisibility(prj.fileSet).visible;
    for (var i = 0; i < visibleFiles.length; i++) {
      if (visibleFiles[i].filename === filename && visibleFiles[i].content && !isLikelyNonPython(visibleFiles[i].content)) {
        return visibleFiles[i].content;
      }
    }
    for (var j = 0; j < visibleFiles.length; j++) {
      if (visibleFiles[j].filename === 'main.py' && visibleFiles[j].content) {
        return visibleFiles[j].content;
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
 * Checks whether text contains Hebrew characters.
 */
function containsHebrew(text) {
  return typeof text === 'string' && /[\u0590-\u05FF]/.test(text);
}

/**
 * Checks whether an LLM reply contains stray non-Hebrew/non-English scripts
 * (such as Cyrillic, Arabic, CJK, extended Latin diacritics, or replacement chars)
 * outside fenced/inline code blocks.
 */
function hasScriptContamination(text) {
  if (!text || typeof text !== 'string') return false;
  var prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
  return /[\u0400-\u04FF\u0600-\u06FF\u0750-\u077F\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF\u0100-\u024F\uFFFD]/.test(prose);
}

/**
 * Strips stray non-Hebrew/non-ASCII characters outside code blocks as a last-resort safeguard.
 */
function sanitizeContaminatedText(text) {
  if (!text || typeof text !== 'string') return text;
  var parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (var i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      parts[i] = parts[i].replace(/[\u0400-\u04FF\u0600-\u06FF\u0750-\u077F\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF\u0100-\u024F\uFFFD]+/g, '');
    }
  }
  return parts.join('');
}

/**
 * Extracts streamed text delta or completed content from a single SSE/NDJSON line.
 */
function parseOllamaStreamLine(rawLine, useNativeChatApi) {
  var line = (rawLine || '').trim();
  if (!line) return { done: false, content: '' };

  if (line.indexOf('data:') === 0) {
    line = line.substring(5).trim();
  }
  if (!line || line === '[DONE]') {
    return { done: line === '[DONE]', content: '' };
  }

  var parsed;
  try {
    parsed = JSON.parse(line);
  } catch (e) {
    return { done: false, content: '' };
  }

  if (parsed && parsed.error) {
    var errMsg = (typeof parsed.error === 'string') ? parsed.error : (parsed.error.message || 'Ollama stream error');
    return { error: errMsg };
  }

  if (useNativeChatApi) {
    var msgContent = (parsed && parsed.message && typeof parsed.message.content === 'string')
      ? parsed.message.content
      : '';
    return { done: Boolean(parsed && parsed.done), content: msgContent };
  }

  var deltaContent = '';
  var finished = false;
  if (parsed && parsed.choices && parsed.choices.length > 0) {
    var choice = parsed.choices[0];
    if (choice.delta && typeof choice.delta.content === 'string') {
      deltaContent = choice.delta.content;
    } else if (choice.message && typeof choice.message.content === 'string') {
      deltaContent = choice.message.content;
    }
    if (choice.finish_reason) {
      finished = true;
    }
  }
  return { done: finished, content: deltaContent };
}

/**
 * Generic helper to send request to LLM backend (Codex or Ollama)
 */
function queryOllama(messages, temperature, retries, modelOverride, extraOptions) {
  if (typeof retries !== 'number') retries = 2;

  var opts = (extraOptions && typeof extraOptions === 'object') ? extraOptions : {};
  if (modelOverride && typeof modelOverride === 'object') {
    opts = modelOverride;
    modelOverride = opts.model;
  }

  var isCodex = (AI_PROVIDER === 'codex');
  var targetHost = isCodex ? getDockerHostIp() : (resolvedOllamaHost || OLLAMA_HOST);
  var targetPort = isCodex ? CODEX_PORT : OLLAMA_PORT;
  var targetModel = isCodex ? 'codex' : (modelOverride || AI_MODEL);
  var useNativeChatApi = !isCodex && targetModel.indexOf('qwen3') === 0;
  var useStream = !isCodex && (opts.stream !== false);
  var tempVal = typeof temperature === 'number' ? temperature : 0.3;
  var maxTokens = (typeof opts.maxTokens === 'number' && opts.maxTokens > 0) ? opts.maxTokens : null;
  var totalTimeoutMs = (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0) ? opts.timeoutMs : 120000;
  var idleTimeoutMs = (typeof opts.idleTimeoutMs === 'number' && opts.idleTimeoutMs > 0)
    ? opts.idleTimeoutMs
    : (useStream ? 45000 : totalTimeoutMs);

  return new Promise(function(resolve, reject) {
    var settled = false;
    var totalTimer = null;

    var requestBody;
    if (useNativeChatApi) {
      var nativeOpts = { temperature: tempVal };
      if (maxTokens) nativeOpts.num_predict = maxTokens;
      requestBody = {
        model: targetModel,
        messages: messages,
        stream: useStream,
        think: false,
        options: nativeOpts
      };
    } else {
      requestBody = {
        model: targetModel,
        messages: messages,
        temperature: tempVal
      };
      if (useStream) requestBody.stream = true;
      if (maxTokens) requestBody.max_tokens = maxTokens;
    }
    var payload = JSON.stringify(requestBody);

    var options = {
      hostname: targetHost,
      port: targetPort,
      path: useNativeChatApi ? '/api/chat' : '/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    var cleanup = function(reqRef) {
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (reqRef) {
        try { reqRef.setTimeout(0); } catch (e) {}
      }
    };

    var req = http.request(options, function(res) {
      var rawChunks = [];
      var streamBuffer = '';
      var streamedText = '';
      var streamError = null;
      var contentType = (res.headers && res.headers['content-type']) ? String(res.headers['content-type']).toLowerCase() : '';
      var expectStream = useStream && res.statusCode === 200 && (
        contentType.indexOf('event-stream') !== -1 ||
        contentType.indexOf('ndjson') !== -1 ||
        contentType.indexOf('stream') !== -1 ||
        contentType === ''
      );

      res.on('data', function(chunk) {
        if (settled) return;
        var buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        rawChunks.push(buf);

        if (expectStream) {
          streamBuffer += buf.toString('utf8');
          var lines = streamBuffer.split('\n');
          streamBuffer = lines.pop() || '';
          for (var i = 0; i < lines.length; i++) {
            var parsedLine = parseOllamaStreamLine(lines[i], useNativeChatApi);
            if (parsedLine.error) {
              streamError = parsedLine.error;
              break;
            }
            if (parsedLine.content) {
              streamedText += parsedLine.content;
            }
          }
        }
      });

      res.on('end', function() {
        if (settled) return;
        settled = true;
        cleanup(req);

        if (expectStream && streamBuffer.trim() && !streamError) {
          var tailLine = parseOllamaStreamLine(streamBuffer, useNativeChatApi);
          if (tailLine.error) streamError = tailLine.error;
          else if (tailLine.content) streamedText += tailLine.content;
        }

        if (streamError) {
          return reject(new Error(streamError));
        }

        var body = Buffer.concat(rawChunks).toString('utf8');
        if (expectStream && streamedText.length > 0) {
          return resolve(streamedText);
        }

        try {
          var parsed = JSON.parse(body);
          if (useNativeChatApi && parsed && parsed.message && typeof parsed.message.content === 'string') {
            resolve(parsed.message.content);
          } else if (parsed && parsed.choices && parsed.choices.length > 0 && parsed.choices[0].message) {
            resolve(parsed.choices[0].message.content);
          } else if (parsed && parsed.error) {
            var errMsg = (typeof parsed.error === 'string') ? parsed.error : (parsed.error.message || (isCodex ? 'Codex' : 'Ollama') + ' API error');
            reject(new Error(errMsg));
          } else if (expectStream && body.indexOf('data:') !== -1) {
            // Fallback SSE scan if stream chunks had no content
            resolve(streamedText);
          } else {
            reject(new Error('Unexpected ' + (isCodex ? 'Codex' : 'Ollama') + ' response format'));
          }
        } catch (e) {
          if (expectStream && streamedText.length > 0) {
            resolve(streamedText);
          } else {
            reject(new Error('Failed to parse ' + (isCodex ? 'Codex' : 'Ollama') + ' JSON: ' + e.message + ' (Raw: ' + body.substring(0, 200) + ')'));
          }
        }
      });
    });

    var triggerRetryOrReject = function(logLabel, errToThrow, isTimeout) {
      if (settled) return;
      settled = true;
      cleanup(req);
      try { req.abort(); } catch (e) {}

      var allowRetry = !isTimeout || opts.retryOnTimeout !== false;
      if (retries > 0 && allowRetry) {
        console.warn('[queryAiBackend] ' + logLabel + ', retrying in 600ms... (' + retries + ' attempts left)');
        setTimeout(function() {
          queryOllama(messages, temperature, retries - 1, modelOverride, opts).then(resolve, reject);
        }, 600);
      } else {
        reject(errToThrow);
      }
    };

    req.on('error', function(err) {
      if (settled) return;
      if (!isCodex && err && (err.code === 'EAI_AGAIN' || err.code === 'ENOTFOUND') && !resolvedOllamaHost) {
        settled = true;
        cleanup(req);
        var fallbackIp = getDockerHostIp();
        if (fallbackIp && fallbackIp !== targetHost) {
          console.warn('[queryAiBackend] DNS lookup failed for ' + targetHost + ', falling back to Docker host ' + fallbackIp);
          resolvedOllamaHost = fallbackIp;
          return queryOllama(messages, temperature, retries, modelOverride, opts).then(resolve, reject);
        }
      }
      if (isCodex && retries === 0) {
        settled = true;
        cleanup(req);
        console.warn('[queryAiBackend] Codex bridge failed (' + (err && err.message) + '), falling back to Ollama...');
        AI_PROVIDER = 'ollama';
        return queryOllama(messages, temperature, 1, modelOverride, opts).then(resolve, reject);
      }
      triggerRetryOrReject('Transient network error (' + (err && err.message) + ')', err, false);
    });

    req.setTimeout(idleTimeoutMs, function() {
      triggerRetryOrReject(
        'Request timed out (no data for ' + Math.round(idleTimeoutMs / 1000) + 's)',
        new Error('Request timed out to ' + (isCodex ? 'Codex' : 'Ollama')),
        true
      );
    });

    totalTimer = setTimeout(function() {
      triggerRetryOrReject(
        'Request exceeded ' + Math.round(totalTimeoutMs / 1000) + 's total limit',
        new Error('Request timed out to ' + (isCodex ? 'Codex' : 'Ollama')),
        true
      );
    }, totalTimeoutMs);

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
      promptSnippet: '', // Prompts are not saved (privacy guarantee: AI runs offline and student prompts/code are never stored)
      responseSnippet: '',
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
 * Strips leading slashes, "./", and "Root/" prefixes from a Codeboard file path.
 */
function stripRootPrefix(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  return filePath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^Root\//, '')
    .replace(/^(?:\.\/)+/, '');
}

/**
 * Builds the Python environment setup snippet shared by AI Tutor runners so
 * relative paths (e.g. pd.read_csv("grades.csv")) resolve seamlessly under Root/.
 */
function buildPythonEnvPreamble() {
  return [
    'def setup_cobo_environment(script_dir, project_dir, target_dir=None):',
    '    import builtins',
    '    orig_open = builtins.open',
    '',
    '    def _strip_root_prefix(p):',
    '        p = p.replace("\\\\", "/")',
    '        while p.startswith("./"):',
    '            p = p[2:]',
    '        if p.startswith("Root/"):',
    '            return p[5:]',
    '        return p',
    '',
    '    def cobo_open(file, *args, **kwargs):',
    '        raw_mode = args[0] if args else kwargs.get("mode", "r")',
    '        mode = raw_mode if isinstance(raw_mode, str) else "r"',
    '        raw_path = os.fspath(file) if isinstance(file, (str, os.PathLike)) else None',
    '        file_str = raw_path if isinstance(raw_path, str) else None',
    '        if file_str:',
    '            if any(m in mode for m in ("w", "a", "+", "x")):',
    '                try:',
    '                    return orig_open(file, *args, **kwargs)',
    '                except OSError as e:',
    '                    if getattr(e, "errno", None) == 30:',
    '                        clean_rel = _strip_root_prefix(file_str).lstrip("/")',
    '                        tmp_target = os.path.join("/tmp", "cobo_out", clean_rel)',
    '                        os.makedirs(os.path.dirname(tmp_target), exist_ok=True)',
    '                        return orig_open(tmp_target, *args, **kwargs)',
    '                    raise',
    '',
    '            if not os.path.isabs(file_str):',
    '                clean_rel = _strip_root_prefix(file_str).lstrip("/")',
    '                candidates = [',
    '                    file_str,',
    '                    os.path.join(project_dir, file_str),',
    '                ]',
    '                if target_dir:',
    '                    candidates.append(os.path.join(target_dir, clean_rel))',
    '                candidates.extend([',
    '                    os.path.join(project_dir, "Root", clean_rel),',
    '                    os.path.join(script_dir, clean_rel),',
    '                    os.path.join("/tmp", "cobo_out", clean_rel),',
    '                ])',
    '                for cand in candidates:',
    '                    if os.path.isfile(cand):',
    '                        try:',
    '                            return orig_open(cand, *args, **kwargs)',
    '                        except Exception:',
    '                            pass',
    '',
    '        return orig_open(file, *args, **kwargs)',
    '',
    '    builtins.open = cobo_open',
    ''
  ].join('\n');
}

/**
 * Assembles the file list for Mantra execution from clientFiles, DB files,
 * and optional active code override while resolving MainFileForRunning.
 */
function buildMantraProjectFiles(prj, targetFilename, code, clientFiles, options) {
  options = options || {};
  var cleanTarget = stripRootPrefix(targetFilename) || 'main.py';
  var projectMainFile = cleanTarget;

  if (prj && prj.fileSet) {
    for (var k = 0; k < prj.fileSet.length; k++) {
      if (prj.fileSet[k].filename === 'codeboard.json' && prj.fileSet[k].content) {
        try {
          var parsedConfig = JSON.parse(prj.fileSet[k].content);
          if (parsedConfig && parsedConfig.MainFileForRunning) {
            projectMainFile = stripRootPrefix(parsedConfig.MainFileForRunning) || cleanTarget;
          }
        } catch (e) {}
        break;
      }
    }
  }

  if (cleanTarget === 'main.py' && projectMainFile && projectMainFile.length > 8 &&
      projectMainFile.slice(-8) === '/main.py') {
    cleanTarget = projectMainFile;
  }

  var files = [];
  var addedFilenames = {};

  // 1. Add files passed directly from client (the live editor files)
  if (clientFiles && Array.isArray(clientFiles) && clientFiles.length > 0) {
    clientFiles.forEach(function(f) {
      if (!f || f.isFolder || !f.filename) return;
      var relName = stripRootPrefix(f.filename);
      if (!relName || relName === 'codeboard.json') return;
      var baseName = relName.split('/').pop();
      var fullPath = 'Root/' + relName;
      if (f.content !== undefined && f.content !== null) {
        files.push({ filename: fullPath, content: f.content });
        addedFilenames[fullPath] = true;
        if (relName === baseName) {
          addedFilenames[baseName] = true;
        }
      }
    });
  }

  // 2. Include any remaining files from database (e.g. hidden files/datasets)
  if (prj && prj.fileSet) {
    prj.fileSet.forEach(function(f) {
      if (!f || f.isFolder || !f.filename) return;
      var rawDbPath = (f.path ? f.path + '/' : '') + f.filename;
      var relName = stripRootPrefix(rawDbPath);
      if (!relName || relName === 'codeboard.json') return;
      var baseName = relName.split('/').pop();
      var fullPath = 'Root/' + relName;
      if (addedFilenames[fullPath] || (relName === baseName && addedFilenames[baseName])) return;
      if (f.content !== undefined && f.content !== null) {
        files.push({ filename: fullPath, content: f.content });
        addedFilenames[fullPath] = true;
      }
    });
  }

  var targetPath = 'Root/' + cleanTarget;
  var applyCodeOverride = options.forceCodeOverride
    ? (typeof code === 'string' && code.length > 0)
    : (code && typeof code === 'string' && code.trim().length > 0 && !isLikelyNonPython(code));

  if (applyCodeOverride) {
    var updated = false;
    for (var fIdx = 0; fIdx < files.length; fIdx++) {
      if (files[fIdx].filename === targetPath) {
        files[fIdx].content = code;
        updated = true;
        break;
      }
    }
    if (!updated) {
      files.push({ filename: targetPath, content: code });
    }
  }

  return {
    files: files,
    cleanTarget: cleanTarget,
    targetPath: targetPath,
    projectMainFile: projectMainFile
  };
}

/**
 * Executes the complete Python project in a sandboxed Mantra container,
 * capturing actual stdout and any runtime errors/tracebacks.
 */
function executeFullProgram(projectId, code, targetFilename, clientFiles) {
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

    var bundle = buildMantraProjectFiles(prj, targetFilename, code, clientFiles, {
      forceCodeOverride: false
    });
    var files = bundle.files;
    var runnerCandidates = [bundle.projectMainFile, bundle.cleanTarget];

    var aiRunnerPy = [
      'import sys',
      'import os',
      'import traceback',
      '',
      buildPythonEnvPreamble(),
      'def _resolve_target_path(script_dir, project_dir, candidates):',
      '    for rel in candidates:',
      '        if not rel:',
      '            continue',
      '        rel_clean = rel.replace("\\\\", "/")',
      '        while rel_clean.startswith("./"):',
      '            rel_clean = rel_clean[2:]',
      '        if rel_clean.startswith("Root/"):',
      '            rel_clean = rel_clean[5:]',
      '        for base in (script_dir, project_dir):',
      '            cand = os.path.abspath(os.path.join(base, rel_clean))',
      '            if os.path.isfile(cand):',
      '                return cand',
      '    return os.path.abspath(os.path.join(script_dir, "main.py"))',
      '',
      'def main():',
      '    script_dir = os.path.dirname(os.path.abspath(__file__))',
      '    project_dir = os.getcwd()',
      '    target_path = _resolve_target_path(script_dir, project_dir, ' + JSON.stringify(runnerCandidates) + ')',
      '    target_dir = os.path.dirname(target_path)',
      '',
      '    for p in (target_dir, script_dir, project_dir):',
      '        if p and p not in sys.path:',
      '            sys.path.insert(0, p)',
      '',
      '    setup_cobo_environment(script_dir, project_dir, target_dir)',
      '    sys.argv = [target_path]',
      '',
      '    with open(target_path, "r", encoding="utf-8", errors="replace") as f:',
      '        source = f.read()',
      '',
      '    exec_globals = {"__name__": "__main__", "__file__": target_path}',
      '    try:',
      '        code_obj = compile(source, target_path, "exec")',
      '        exec(code_obj, exec_globals)',
      '    except SystemExit:',
      '        raise',
      '    except SyntaxError as e:',
      '        traceback.print_exception(type(e), e, None)',
      '        sys.exit(1)',
      '    except BaseException as e:',
      '        tb = e.__traceback__',
      '        user_tb = tb.tb_next if (tb and tb.tb_next) else tb',
      '        traceback.print_exception(type(e), e, user_tb)',
      '        sys.exit(1)',
      '    finally:',
      '        sys.stdout.flush()',
      '        sys.stderr.flush()',
      '',
      'if __name__ == "__main__":',
      '    main()'
    ].join('\n');

    files.push({
      filename: 'Root/cobo_ai_runner.py',
      content: aiRunnerPy
    });

    files.push({
      filename: 'Root/codeboard.json',
      content: JSON.stringify({
        MainFileForRunning: 'cobo_ai_runner.py',
        TargetFileForRunning: bundle.projectMainFile
      })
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
 * Builds targeted pedagogical prompt rules for non-fatal runtime warnings
 * (distinguishing pandas SettingWithCopyWarning, groupby nuisance warnings, and general warnings).
 */
function buildWarningGuidance(warnType, code, outputText) {
  var combinedText = (warnType || '') + '\n' + (outputText || '');
  var isSettingWithCopy = /SettingWithCopyWarning/i.test(combinedText);
  var isGroupbyNuisance = !isSettingWithCopy && (
    /nuisance|dropping of nuisance columns/i.test(combinedText) ||
    (/FutureWarning/i.test(combinedText) && /groupby/i.test(code || ''))
  );

  if (isGroupbyNuisance) {
    return {
      isGroupbyNuisance: true,
      isSettingWithCopy: false,
      systemRules: '2. PANDAS GROUPBY RULES: To eliminate the "Dropping of nuisance columns" warning on DataFrame reductions, present ONLY the two canonical solutions:\n' +
        '   - SOLUTION 1 (Preferred): Select the numeric column on the groupby object: df_grouped["column"].mean()\n' +
        '   - SOLUTION 2 (Alternative): Pass numeric_only=True: df_grouped.mean(numeric_only=True)\n' +
        '   - NEVER recommend pre-slicing columns before groupby (do NOT suggest df[["col"]].groupby(...) or df[["key", "col"]].groupby(...)).\n' +
        '   - NEVER recommend .loc for filtering non-numeric columns.\n',
      summaryRule: '4. Provide a clear, actionable Tier-3 warning explanation: explain what the warning means, give a generic 2-3 line minimal code pattern showing how to address it, followed by 2 short bullet points presenting the two canonical solutions.',
      howToAddressSection: '   - **How to Address**: 2 short bullet points presenting the two canonical solutions (df_grouped["count"].mean() and numeric_only=True).\n',
      lineRule: '   - Explain why the groupby reduction triggered a nuisance-column warning and show the preferred column selection (`df_grouped["column"].mean()`) or `numeric_only=True`.'
    };
  }

  if (isSettingWithCopy) {
    return {
      isGroupbyNuisance: false,
      isSettingWithCopy: true,
      systemRules: '2. PANDAS CHAINED ASSIGNMENT RULES (SettingWithCopyWarning):\n' +
        '   - Explain that chained indexing such as `df[col][cond] = val` or `df[cond][col] = val` may operate on a temporary copy/slice of the DataFrame instead of modifying the original DataFrame reliably.\n' +
        '   - Show the single-step `.loc` indexing pattern (`df.loc[row_condition, "column"] = value`) as the clean, safe way to eliminate SettingWithCopyWarning.\n',
      summaryRule: '4. Explain what SettingWithCopyWarning means on chained indexing and show a minimal `.loc[condition, column] = value` syntax scaffold.',
      howToAddressSection: '   - **How to Address**: Show how to replace chained indexing with `.loc[row_condition, "column"] = value` to update the DataFrame safely without triggering SettingWithCopyWarning.\n',
      lineRule: '   - Explain that chained indexing (`df["col"][cond] = val`) triggers `SettingWithCopyWarning` because pandas may assign onto a temporary copy/slice rather than safely modifying the original DataFrame, and show the clean `.loc` fix (`df.loc[cond, "col"] = val`).'
    };
  }

  return {
    isGroupbyNuisance: false,
    isSettingWithCopy: false,
    systemRules: '2. WARNING ANALYSIS RULES: Explain what `' + (warnType || 'Warning') + '` means in this context, why the code triggered it, and how to update the expression cleanly to avoid the warning.\n',
    summaryRule: '4. Provide a concise explanation of the warning and a minimal syntax pattern showing how to eliminate it.',
    howToAddressSection: '   - **How to Address**: 1-2 short bullet points showing how to update the code to resolve `' + (warnType || 'Warning') + '`.\n',
    lineRule: '   - Explain why this line triggered `' + (warnType || 'Warning') + '` and how to rewrite the line cleanly to avoid it.'
  };
}

/**
 * Executes the generated scaffold in the Mantra sandbox against the student's project context.
 * If the scaffold fails with a KeyError or syntax error, auto-repairs it to the verified pattern.
 */
function verifyScaffoldInSandbox(projectId, code, targetFilename, reply, clientFiles) {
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

    return executeFullProgram(projectId, testPy, targetFilename, clientFiles).then(function(runRes) {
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
exports.getHintLadder = function(projectId, userName, code, errorOutput, variables, level, targetFilename, runCompletedCleanly, forceRecheck, clientFiles, useExistingOutput) {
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
      var warnGuidance = buildWarningGuidance(errorType, code, actualErrorOutput);
      var warnSystemPrompt = 'You are a warm, supportive, and pedagogical computer science tutor for university Python students.\n' +
        'The student code executed successfully to completion without crashing, but emitted a library WARNING (' + errorType + ').\n' +
        'CRITICAL RULES:\n' +
        '1. The code runs and did NOT crash. Do NOT claim the code crashed, failed, or that unrelated statements are broken.\n' +
        warnGuidance.systemRules +
        '3. FORMAT REQUIREMENT: Break your response into several short lines or bullet points (maximum 1-2 sentences per line). NEVER write one long continuous paragraph or single long line.\n' +
        warnGuidance.summaryRule;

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
        return verifyScaffoldInSandbox(projectId, code, targetFilename, reply, clientFiles);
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
      return verifyScaffoldInSandbox(projectId, code, targetFilename, reply, clientFiles);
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

    // 1. If runCompletedCleanly and not forceRecheck, evaluate directly without re-executing
    if (runCompletedCleanly && !forceRecheck) {
      return processHint('', '');
    }

    // 2. Only if useExistingOutput is explicitly true (and not forceRecheck), evaluate provided errorOutput without executing
    if (useExistingOutput && !forceRecheck && errorOutput && typeof errorOutput === 'string' && errorOutput.trim().length > 0) {
      return processHint(errorOutput, errorOutput);
    }

    // 3. In all other cases (e.g. Re-check clicked, forceRecheck is true, or no existing output):
    // ALWAYS run the program in Mantra with the live client files to capture actual current warnings/errors
    return executeFullProgram(projectId, code, targetFilename, clientFiles).then(function(runRes) {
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
    var tableMatches = code.match(/([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*((?:pd\.)?(?:read_csv|DataFrame)|.*\.groupby)/g);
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
 * Normalizes question text for robust deduplication and comparison
 */
function normalizeQuestionText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/[`'".,?!:;(){}\[\]\-_/\\#*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks whether two questions are identical or semantically duplicate
 */
function areQuestionsDuplicate(qText1, qText2) {
  var norm1 = normalizeQuestionText(qText1);
  var norm2 = normalizeQuestionText(qText2);
  if (!norm1 || !norm2) return false;
  if (norm1 === norm2) return true;

  // Substring containment for long question bodies
  if (norm1.length >= 20 && norm2.indexOf(norm1) !== -1) return true;
  if (norm2.length >= 20 && norm1.indexOf(norm2) !== -1) return true;

  // Word overlap / Jaccard similarity on significant content words
  var stopwords = {
    'the': 1, 'how': 1, 'what': 1, 'can': 1, 'you': 1, 'for': 1, 'and': 1, 'with': 1,
    'from': 1, 'that': 1, 'this': 1, 'does': 1, 'when': 1, 'will': 1, 'why': 1, 'which': 1,
    'are': 1, 'was': 1, 'were': 1, 'been': 1, 'have': 1, 'has': 1, 'had': 1, 'not': 1,
    'but': 1, 'out': 1, 'all': 1, 'any': 1, 'about': 1, 'into': 1, 'each': 1
  };
  var words1 = norm1.split(' ').filter(function(w) { return w.length > 2 && !stopwords[w]; });
  var words2 = norm2.split(' ').filter(function(w) { return w.length > 2 && !stopwords[w]; });

  if (words1.length === 0 || words2.length === 0) return false;

  var set1 = {};
  words1.forEach(function(w) { set1[w] = true; });
  var overlap = 0;
  words2.forEach(function(w) { if (set1[w]) overlap++; });

  var union = Object.keys(set1).length + words2.filter(function(w) { return !set1[w]; }).length;
  var similarity = union > 0 ? (overlap / union) : 0;

  return similarity >= 0.65;
}

/**
 * Checks if a question text is duplicate of any question in a given list
 */
function isQuestionInList(questionText, questionList) {
  if (!Array.isArray(questionList) || questionList.length === 0) return false;
  for (var i = 0; i < questionList.length; i++) {
    if (areQuestionsDuplicate(questionText, questionList[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Validates, normalizes, and guarantees exactly 4 options and a verified correct answer
 */
function sanitizeQuestionOptionsAndAnswer(q) {
  if (!q || typeof q !== 'object') return null;

  if (!q.question || typeof q.question !== 'string' || q.question.trim().length < 8) {
    return null;
  }

  var rawOptions = Array.isArray(q.options) ? q.options : [];
  if (rawOptions.length < 2) return null;

  var optionLetters = ['A', 'B', 'C', 'D'];
  var cleanOptions = [];
  var seenTexts = {};

  for (var i = 0; i < rawOptions.length && i < 4; i++) {
    var rawOpt = rawOptions[i];
    var optText = '';
    if (typeof rawOpt === 'string') {
      optText = rawOpt.trim();
    } else if (rawOpt && typeof rawOpt.text === 'string') {
      optText = rawOpt.text.trim();
    }

    if (!optText) {
      optText = 'Option ' + optionLetters[i];
    }

    // Strip leading "A.", "A)", "Option A: " from option text if model prefixed it
    optText = optText.replace(/^(?:option\s+)?[A-D][\.\:\)\-\s]+/i, '').trim() || optText;

    // Avoid duplicate option texts within the same question
    if (seenTexts[optText.toLowerCase()]) {
      optText += ' (variant ' + (i + 1) + ')';
    }
    seenTexts[optText.toLowerCase()] = true;

    cleanOptions.push({
      id: optionLetters[i],
      text: optText
    });
  }

  // If we have fewer than 4 options, pad to 4 with distinct choices
  while (cleanOptions.length < 4) {
    var nextLetter = optionLetters[cleanOptions.length];
    cleanOptions.push({
      id: nextLetter,
      text: 'None of the above'
    });
  }

  var validIds = cleanOptions.map(function(o) { return o.id; });
  var resolvedCorrect = null;
  var rawCorrect = (q.correctOption || q.answer || q.correct_option || '').toString().trim();

  if (rawCorrect) {
    // 1. Check if rawCorrect directly matches an option ID e.g. "A", "b"
    for (var j = 0; j < validIds.length; j++) {
      if (validIds[j] === rawCorrect.toUpperCase()) {
        resolvedCorrect = validIds[j];
        break;
      }
    }

    // 2. Extract leading letter e.g. "Option A", "A.", "A: ..."
    if (!resolvedCorrect) {
      var matchLetter = rawCorrect.match(/^(?:option\s+)?\(?([A-D])\)?(?:[\.:\s]|$)/i);
      if (matchLetter && matchLetter[1]) {
        var letterUpper = matchLetter[1].toUpperCase();
        if (validIds.indexOf(letterUpper) !== -1) {
          resolvedCorrect = letterUpper;
        }
      }
    }

    // 3. Match against option text
    if (!resolvedCorrect) {
      for (var k = 0; k < cleanOptions.length; k++) {
        var cText = cleanOptions[k].text.toLowerCase();
        if (cText === rawCorrect.toLowerCase() || rawCorrect.toLowerCase().indexOf(cText) !== -1) {
          resolvedCorrect = cleanOptions[k].id;
          break;
        }
      }
    }

    // 4. Check if explanation explicitly mentions which option is correct
    if (!resolvedCorrect && q.explanation && typeof q.explanation === 'string') {
      var expMatch = q.explanation.match(/\b(?:option\s+)?([A-D])\s+is\s+(?:the\s+)?(?:correct|standard|recommended)\b/i);
      if (expMatch && expMatch[1]) {
        var expUpper = expMatch[1].toUpperCase();
        if (validIds.indexOf(expUpper) !== -1) {
          resolvedCorrect = expUpper;
        }
      }
    }
  }

  // 5. Guarantee a correct answer: if not resolved, default to 'A'
  if (!resolvedCorrect || validIds.indexOf(resolvedCorrect) === -1) {
    resolvedCorrect = 'A';
  }

  var explanation = (q.explanation || '').trim();
  if (!explanation) {
    var correctOptObj = cleanOptions.filter(function(o) { return o.id === resolvedCorrect; })[0];
    explanation = 'Option ' + resolvedCorrect + ' (' + (correctOptObj ? correctOptObj.text : '') + ') is the correct solution for this code.\nThe alternative options do not satisfy the program requirements.';
  }

  return {
    question: q.question.trim(),
    codeSnippet: q.codeSnippet || '',
    category: q.category || 'General',
    options: cleanOptions,
    correctOption: resolvedCorrect,
    explanation: explanation
  };
}

/**
 * Detects unfinished Python functions that contain ONLY "pass" (or only docstrings/comments and pass).
 * These represent student exercise stubs that students must implement.
 */
function detectEmptyPassFunctions(code) {
  if (!code || typeof code !== 'string') return [];
  var lines = code.split('\n');
  var emptyFunctions = [];
  var i = 0;

  while (i < lines.length) {
    var line = lines[i];
    var defMatch = line.match(/^([ \t]*)def\s+([a-zA-Z_]\w*)\s*\(/);
    if (defMatch) {
      var baseIndent = defMatch[1].length;
      var fnName = defMatch[2];

      var headerLines = [line];
      var headerEndMatch = line.match(/\)\s*(?:->[^:]+)?:\s*([^\n]*)$/);
      while (i < lines.length && !headerEndMatch) {
        i++;
        if (i < lines.length) {
          headerLines.push(lines[i]);
          headerEndMatch = lines[i].match(/\)\s*(?:->[^:]+)?:\s*([^\n]*)$/);
        }
      }

      var afterColon = headerEndMatch ? headerEndMatch[1].trim() : '';
      var bodyLines = [];
      if (afterColon) {
        bodyLines.push(afterColon);
      }

      i++;
      while (i < lines.length) {
        var bodyLine = lines[i];
        if (bodyLine.trim() === '') {
          bodyLines.push(bodyLine);
          i++;
          continue;
        }

        var indentMatch = bodyLine.match(/^([ \t]*)/);
        var currentIndent = indentMatch ? indentMatch[1].length : 0;

        if (currentIndent <= baseIndent) {
          break;
        }

        bodyLines.push(bodyLine);
        i++;
      }

      var bodyText = bodyLines.join('\n');
      var stripped = bodyText.replace(/"""[\s\S]*?"""/g, '').replace(/'''[\s\S]*?'''/g, '');
      stripped = stripped.replace(/#[^\n]*/g, '');
      var trimmed = stripped.trim();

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
exports.detectEmptyPassFunctions = detectEmptyPassFunctions;

/**
 * Dynamic question generator for General Python code (functions, loops, lists, algorithms)
 */
function generateGeneralPythonQuestions(code, targetFilename, emptyPassFunctions) {
  if (!emptyPassFunctions) {
    emptyPassFunctions = detectEmptyPassFunctions(code);
  }
  var fnMatches = (code || '').match(/def\s+([a-zA-Z_]\w*)/g);
  var fnNames = fnMatches ? fnMatches.map(function(m) { return m.replace(/^def\s+/, '').trim(); }) : [];
  var activeFnNames = fnNames.filter(function(fn) { return emptyPassFunctions.indexOf(fn) === -1; });

  // If there are NO active completed functions (e.g. all functions are exercise stubs with pass):
  if (activeFnNames.length === 0) {
    return [
      {
        question: 'In Python, which membership operator is used to test whether an element exists within a collection (such as a list or string)?',
        codeSnippet: 'element in collection',
        category: 'Python Idioms & Operators',
        options: [
          { id: 'A', text: 'in' },
          { id: 'B', text: 'has' },
          { id: 'C', text: 'contains' },
          { id: 'D', text: 'exists' }
        ],
        correctOption: 'A',
        explanation: 'The \'in\' operator checks for membership in iterable collections such as lists, strings, and tuples.'
      },
      {
        question: 'How can you iterate through a list while accessing both the index and the value at each position?',
        codeSnippet: 'for index, item in ...',
        category: 'Loop Traversal & Iteration',
        options: [
          { id: 'A', text: 'for index, item in enumerate(items):' },
          { id: 'B', text: 'for index, item in items.items():' },
          { id: 'C', text: 'for item, index in range(items):' },
          { id: 'D', text: 'for index, item in zip(items):' }
        ],
        correctOption: 'A',
        explanation: 'enumerate(items) yields (index, item) pairs on each iteration, allowing simultaneous access to indices and values.'
      },
      {
        question: 'What does the slice expression items[::-1] return when applied to a list?',
        codeSnippet: 'items[::-1]',
        category: 'Sequence Slicing',
        options: [
          { id: 'A', text: 'A new list containing all items in reverse order' },
          { id: 'B', text: 'The last element of the list' },
          { id: 'C', text: 'A copy of the list with the first item removed' },
          { id: 'D', text: 'An IndexError' }
        ],
        correctOption: 'A',
        explanation: 'A step size of -1 in slice notation [start:stop:step] reverses the sequence from right to left.'
      },
      {
        question: 'Which method should you use to append a single new element to the end of an existing Python list?',
        codeSnippet: 'items.append(new_item)',
        category: 'Data Structures & Lists',
        options: [
          { id: 'A', text: 'items.append(new_item)' },
          { id: 'B', text: 'items.push(new_item)' },
          { id: 'C', text: 'items.add(new_item)' },
          { id: 'D', text: 'items.insert_end(new_item)' }
        ],
        correctOption: 'A',
        explanation: 'list.append(x) adds item x to the end of the list in O(1) amortized time. push() is not a Python list method.'
      },
      {
        question: 'In Python, what does bool([]) evaluate to when checking whether a list is empty in a conditional statement?',
        codeSnippet: 'bool([])',
        category: 'Conditional Evaluation & Truthiness',
        options: [
          { id: 'A', text: 'False, because empty sequences are considered falsy' },
          { id: 'B', text: 'True, because an initialized list object exists' },
          { id: 'C', text: 'None' },
          { id: 'D', text: 'Raises a TypeError' }
        ],
        correctOption: 'A',
        explanation: 'Empty containers ([], {}, (), "") evaluate to False in boolean contexts in Python.'
      },
      {
        question: 'How can you safely retrieve a value from a dictionary \'d\' with a fallback default if the key is not found?',
        codeSnippet: 'd.get(key, default)',
        category: 'Dictionaries & Error Handling',
        options: [
          { id: 'A', text: 'd.get(key, default)' },
          { id: 'B', text: 'd[key] or default' },
          { id: 'C', text: 'd.find(key, default)' },
          { id: 'D', text: 'd.fetch(key, default)' }
        ],
        correctOption: 'A',
        explanation: 'dict.get(key, default) avoids KeyError exceptions by returning default if key is not present.'
      },
      {
        question: 'How can you create a new list containing only the positive numbers from a list \'nums\' using list comprehension?',
        codeSnippet: '[x for x in nums if x > 0]',
        category: 'List Comprehensions',
        options: [
          { id: 'A', text: '[x for x in nums if x > 0]' },
          { id: 'B', text: '[x if x > 0 for x in nums]' },
          { id: 'C', text: 'filter(nums, x > 0)' },
          { id: 'D', text: '[nums.filter(x > 0)]' }
        ],
        correctOption: 'A',
        explanation: 'The syntax [expr for var in iterable if condition] filters and collects items matching the condition.'
      },
      {
        question: 'What is the standard built-in function to determine the number of elements in a list, string, or dictionary?',
        codeSnippet: 'len(collection)',
        category: 'Built-in Functions',
        options: [
          { id: 'A', text: 'len(collection)' },
          { id: 'B', text: 'collection.length()' },
          { id: 'C', text: 'collection.size()' },
          { id: 'D', text: 'count(collection)' }
        ],
        correctOption: 'A',
        explanation: 'len() is the standard Python built-in function returning the length/cardinality of a collection.'
      }
    ];
  }

  var mainFn = activeFnNames[0] || 'search_print';

  var p1 = 'L';
  var p2 = 'x';
  try {
    var fnParamRegex = new RegExp('def\\s+' + mainFn + '\\s*\\(([^)]*)\\)');
    var fnParamMatch = (code || '').match(fnParamRegex);
    if (fnParamMatch && fnParamMatch[1]) {
      var params = fnParamMatch[1].split(',').map(function(p) { return p.trim().split('=')[0].trim(); }).filter(Boolean);
      if (params[0]) p1 = params[0];
      if (params[1]) p2 = params[1];
    }
  } catch (e) {}

  return [
    {
      question: 'What does the function \'' + mainFn + '\' return when the search value \'' + p2 + '\' is found in \'' + p1 + '\'?',
      codeSnippet: mainFn + '(' + p1 + ', ' + p2 + ')',
      category: 'Return Values & Output Prediction',
      options: [
        { id: 'A', text: 'True' },
        { id: 'B', text: 'False' },
        { id: 'C', text: 'None' },
        { id: 'D', text: '-1' }
      ],
      correctOption: 'A',
      explanation: 'When an element matching ' + p2 + ' is found in ' + p1 + ', the function executes \'return True\' immediately.'
    },
    {
      question: 'What does \'' + mainFn + '\' return if the search value \'' + p2 + '\' is not present in \'' + p1 + '\'?',
      codeSnippet: mainFn + '(' + p1 + ', ' + p2 + ')',
      category: 'Control Flow & Return Values',
      options: [
        { id: 'A', text: 'False' },
        { id: 'B', text: 'True' },
        { id: 'C', text: 'None' },
        { id: 'D', text: 'Raises a ValueError' }
      ],
      correctOption: 'A',
      explanation: 'If the loop completes without finding a matching element, execution falls through to the final \'return False\'.'
    },
    {
      question: 'What will happen if \'' + mainFn + '\' is called with an empty collection (' + p1 + ' = [])?',
      codeSnippet: mainFn + '([], ' + p2 + ')',
      category: 'Edge Cases & Robustness',
      options: [
        { id: 'A', text: 'The for loop never executes and the function immediately returns False' },
        { id: 'B', text: 'It raises an IndexError' },
        { id: 'C', text: 'It returns True because an empty collection has no mismatches' },
        { id: 'D', text: 'It enters an infinite loop' }
      ],
      correctOption: 'A',
      explanation: 'When ' + p1 + ' is empty, the for loop performs zero iterations and the code immediately executes \'return False\'.'
    },
    {
      question: 'How can you modify \'' + mainFn + '\' to return the 0-based index of \'' + p2 + '\' when found instead of True?',
      codeSnippet: 'def ' + mainFn + '(' + p1 + ', ' + p2 + '):',
      category: 'Function Modification',
      options: [
        { id: 'A', text: 'Use for index, e in enumerate(' + p1 + '): and return index upon match' },
        { id: 'B', text: 'Change return True to return len(' + p1 + ')' },
        { id: 'C', text: 'Change return True to return ' + p1 + ' + 1' },
        { id: 'D', text: 'Replace the loop with while True' }
      ],
      correctOption: 'A',
      explanation: 'enumerate(' + p1 + ') yields pairs of (index, element) during iteration, allowing you to return the index directly.'
    },
    {
      question: 'How can you modify \'' + mainFn + '\' to count how many times \'' + p2 + '\' appears in \'' + p1 + '\' instead of returning early?',
      codeSnippet: 'def ' + mainFn + '(' + p1 + ', ' + p2 + '):',
      category: 'Function Extension',
      options: [
        { id: 'A', text: 'Initialize count = 0 before the loop, increment count += 1 on match, and return count after the loop' },
        { id: 'B', text: 'Change return True to return True + 1' },
        { id: 'C', text: 'Call ' + mainFn + ' twice and multiply the results' },
        { id: 'D', text: 'Use a nested loop over ' + p1 }
      ],
      correctOption: 'A',
      explanation: 'Initializing a counter to 0 and incrementing on each match without returning early counts all occurrences.'
    },
    {
      question: 'In \'' + mainFn + '\', why is \'return False\' placed after the loop rather than in an \'else\' clause inside the loop?',
      codeSnippet: 'return False',
      category: 'Loop Logic & Control Flow',
      options: [
        { id: 'A', text: 'An else clause inside the loop would exit on the first non-matching element without checking the rest' },
        { id: 'B', text: 'Python syntax forbids else inside a loop' },
        { id: 'C', text: 'To improve memory usage' },
        { id: 'D', text: 'Because False cannot be returned from inside an if/else block' }
      ],
      correctOption: 'A',
      explanation: 'Putting return False inside an else block would prematurely abort after inspecting only the first element.'
    },
    {
      question: 'How can you modify the loop in \'' + mainFn + '\' to search \'' + p1 + '\' in reverse order (from end to start)?',
      codeSnippet: 'for e in ' + p1 + ':',
      category: 'Loop Iteration & Traversal',
      options: [
        { id: 'A', text: 'Use for e in reversed(' + p1 + '): or for e in ' + p1 + '[::-1]:' },
        { id: 'B', text: 'Use for e in -' + p1 + ':' },
        { id: 'C', text: 'Use for e in ' + p1 + '.reverse():' },
        { id: 'D', text: 'Multiply ' + p1 + ' by -1' }
      ],
      correctOption: 'A',
      explanation: 'reversed(' + p1 + ') or the slice ' + p1 + '[::-1] iterates through the collection from right to left.'
    },
    {
      question: 'How can the search in \'' + mainFn + '\' be written in Python in a single line using the membership operator?',
      codeSnippet: mainFn,
      category: 'Python Idioms',
      options: [
        { id: 'A', text: 'return ' + p2 + ' in ' + p1 },
        { id: 'B', text: 'return ' + p1 + '.has(' + p2 + ')' },
        { id: 'C', text: 'return ' + p1 + '.contains(' + p2 + ')' },
        { id: 'D', text: 'return ' + p2 + ' == ' + p1 }
      ],
      correctOption: 'A',
      explanation: 'Python\'s \'in\' operator directly evaluates to True if ' + p2 + ' is present in ' + p1 + ' and False otherwise.'
    },
    {
      question: 'If \'' + p1 + '\' contains multiple duplicate occurrences of \'' + p2 + '\', how does \'' + mainFn + '\' behave?',
      codeSnippet: mainFn,
      category: 'Edge Cases & Duplicates',
      options: [
        { id: 'A', text: 'It returns True as soon as it reaches the first occurrence' },
        { id: 'B', text: 'It raises an error due to duplicate elements' },
        { id: 'C', text: 'It checks all duplicate elements before returning' },
        { id: 'D', text: 'It returns False because duplicates cause ambiguity' }
      ],
      correctOption: 'A',
      explanation: 'Linear search short-circuits: the first time e == x is True, the function exits immediately with True.'
    },
    {
      question: 'What is the worst-case time complexity of \'' + mainFn + '\' as the length of \'' + p1 + '\' (n) scales?',
      codeSnippet: mainFn,
      category: 'Algorithm Complexity',
      options: [
        { id: 'A', text: 'O(n) linear time, because it may inspect every element up to the end' },
        { id: 'B', text: 'O(1) constant time' },
        { id: 'C', text: 'O(n^2) quadratic time' },
        { id: 'D', text: 'O(log n) logarithmic time' }
      ],
      correctOption: 'A',
      explanation: 'In the worst case (when ' + p2 + ' is at the end or not present), the function performs n iterations: O(n).'
    },
    {
      question: 'How can you modify \'' + mainFn + '\' to raise a ValueError if \'' + p2 + '\' is not found, instead of returning False?',
      codeSnippet: 'return False',
      category: 'Exception Handling',
      options: [
        { id: 'A', text: 'Replace return False with: raise ValueError(f"{' + p2 + '} not found in {' + p1 + '}")' },
        { id: 'B', text: 'Change return False to return ValueError' },
        { id: 'C', text: 'Use except ValueError: at the end of the function' },
        { id: 'D', text: 'Replace return False with pass' }
      ],
      correctOption: 'A',
      explanation: 'Using \'raise ValueError(...)\' raises an explicit exception when execution reaches past the end of the loop.'
    },
    {
      question: 'In the loop \'for e in ' + p1 + ':\', what happens to the loop variable \'e\' when the loop finishes completely?',
      codeSnippet: 'for e in ' + p1 + ':',
      category: 'Variable Scope & State',
      options: [
        { id: 'A', text: 'It retains the value of the last element evaluated in the loop' },
        { id: 'B', text: 'It is automatically deleted and reset to None' },
        { id: 'C', text: 'It reverts to the first element in ' + p1 },
        { id: 'D', text: 'Accessing e outside the loop raises a NameError' }
      ],
      correctOption: 'A',
      explanation: 'In Python, for loop variables remain accessible in the local scope after the loop finishes, retaining their last value.'
    }
  ];
}

/**
 * Dynamic question generator for Pandas data analysis code
 */
function generatePandasQuestions(code, tableInfo) {
  var mainTable = tableInfo.tables[0] || 'df';
  var mainCol = tableInfo.columns[0] || 'column_name';
  var secCol = tableInfo.columns[1] || 'category';

  return [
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
      explanation: 'Boolean indexing df[condition] is standard in pandas.\nfilter() or where() do not select row slices conditionally.'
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
    },
    {
      question: 'How can you add a new column \'new_metric\' to ' + mainTable + ' calculated as double the \'' + mainCol + '\' column?',
      codeSnippet: mainTable,
      category: 'Adding Columns',
      options: [
        { id: 'A', text: mainTable + '[\'new_metric\'] = ' + mainTable + '[\'' + mainCol + '\'] * 2' },
        { id: 'B', text: mainTable + '.add_column(\'new_metric\', ' + mainCol + ' * 2)' },
        { id: 'C', text: mainTable + '.new_column = ' + mainCol + ' * 2' },
        { id: 'D', text: mainTable + '[\'new_metric\'] = append(' + mainCol + ' * 2)' }
      ],
      correctOption: 'A',
      explanation: 'Assigning to df[\'col\'] = expression creates or updates the column with the vectorized result.'
    },
    {
      question: 'How can you select only the columns [\'' + mainCol + '\', \'' + secCol + '\'] from ' + mainTable + '?',
      codeSnippet: mainTable,
      category: 'Selecting Columns',
      options: [
        { id: 'A', text: mainTable + '[[\'' + mainCol + '\', \'' + secCol + '\']]' },
        { id: 'B', text: mainTable + '.select(\'' + mainCol + '\', \'' + secCol + '\')' },
        { id: 'C', text: mainTable + '(\'' + mainCol + '\', \'' + secCol + '\')' },
        { id: 'D', text: mainTable + '.get_columns([\'' + mainCol + '\', \'' + secCol + '\'])' }
      ],
      correctOption: 'A',
      explanation: 'Passing a list of column names inside double brackets df[[col1, col2]] returns a subset DataFrame.'
    },
    {
      question: 'How can you calculate the average (mean) of the \'' + mainCol + '\' column in ' + mainTable + '?',
      codeSnippet: mainTable,
      category: 'Aggregating Data',
      options: [
        { id: 'A', text: mainTable + '[\'' + mainCol + '\'].mean()' },
        { id: 'B', text: mainTable + '[\'' + mainCol + '\'].average()' },
        { id: 'C', text: mainTable + '.avg(\'' + mainCol + '\')' },
        { id: 'D', text: 'mean(' + mainTable + '[\'' + mainCol + '\'])' }
      ],
      correctOption: 'A',
      explanation: 'In pandas, Series.mean() calculates the arithmetic mean of numeric data.'
    },
    {
      question: 'How can you append a new row of data to ' + mainTable + ' in modern pandas?',
      codeSnippet: mainTable,
      category: 'Adding Rows',
      options: [
        { id: 'A', text: 'pd.concat([' + mainTable + ', new_row_df], ignore_index=True)' },
        { id: 'B', text: mainTable + '.append(new_row)' },
        { id: 'C', text: mainTable + '.add_row(new_row)' },
        { id: 'D', text: mainTable + ' += new_row' }
      ],
      correctOption: 'A',
      explanation: 'pd.concat([df1, df2], ignore_index=True) is the standard method; .append() is deprecated.'
    },
    {
      question: 'How can you group ' + mainTable + ' by \'' + secCol + '\' and calculate the mean of \'' + mainCol + '\'?',
      codeSnippet: mainTable,
      category: 'Grouping Data',
      options: [
        { id: 'A', text: mainTable + '.groupby(\'' + secCol + '\')[\'' + mainCol + '\'].mean()' },
        { id: 'B', text: mainTable + '.group_by(\'' + secCol + '\').mean(\'' + mainCol + '\')' },
        { id: 'C', text: mainTable + '.aggregate(\'' + secCol + '\', \'' + mainCol + '\')' },
        { id: 'D', text: mainTable + '[\'' + mainCol + '\'].groupby(' + mainTable + ')' }
      ],
      correctOption: 'A',
      explanation: 'df.groupby(col)[target_col].mean() is the canonical pattern for grouped aggregation.'
    },
    {
      question: 'How can you count how many missing (NaN) values exist in ' + mainTable + '[\'' + mainCol + '\']?',
      codeSnippet: mainTable,
      category: 'Data Cleaning',
      options: [
        { id: 'A', text: mainTable + '[\'' + mainCol + '\'].isna().sum()' },
        { id: 'B', text: mainTable + '[\'' + mainCol + '\'].count_nulls()' },
        { id: 'C', text: mainTable + '.missing(\'' + mainCol + '\')' },
        { id: 'D', text: mainTable + '[\'' + mainCol + '\'].empty_count()' }
      ],
      correctOption: 'A',
      explanation: '.isna().sum() sums the boolean Series where missing values evaluate to True.'
    },
    {
      question: 'How can you preview only the first 5 rows of ' + mainTable + '?',
      codeSnippet: mainTable,
      category: 'Inspecting Data',
      options: [
        { id: 'A', text: mainTable + '.head(5)' },
        { id: 'B', text: mainTable + '.first(5)' },
        { id: 'C', text: mainTable + '.top(5)' },
        { id: 'D', text: 'head(' + mainTable + ', 5)' }
      ],
      correctOption: 'A',
      explanation: 'DataFrame.head(n) returns the first n rows cleanly in pandas.'
    },
    {
      question: 'How can you group ' + mainTable + ' by \'' + secCol + '\' and keep \'' + secCol + '\' as a regular column instead of an index?',
      codeSnippet: mainTable + '.groupby(\'' + secCol + '\')',
      category: 'Grouping Data',
      options: [
        { id: 'A', text: mainTable + '.groupby(\'' + secCol + '\', as_index=False)' },
        { id: 'B', text: mainTable + '.groupby(\'' + secCol + '\', keep_column=True)' },
        { id: 'C', text: mainTable + '.groupby(\'' + secCol + '\', index=0)' },
        { id: 'D', text: mainTable + '.groupby(\'' + secCol + '\').reset_columns()' }
      ],
      correctOption: 'A',
      explanation: 'Passing as_index=False to groupby keeps grouping keys as regular DataFrame columns in pandas.'
    },
    {
      question: 'How can you sort ' + mainTable + ' first by \'' + secCol + '\' and then by \'' + mainCol + '\'?',
      codeSnippet: mainTable,
      category: 'Sorting Data',
      options: [
        { id: 'A', text: mainTable + '.sort_values([\'' + secCol + '\', \'' + mainCol + '\'])' },
        { id: 'B', text: mainTable + '.sort_values(\'' + secCol + '\', \'' + mainCol + '\')' },
        { id: 'C', text: mainTable + '.order_by([\'' + secCol + '\', \'' + mainCol + '\'])' },
        { id: 'D', text: mainTable + '.sort([\'' + secCol + '\', \'' + mainCol + '\'])' }
      ],
      correctOption: 'A',
      explanation: 'In pandas, sort_values accepts a list of column names to sort by multiple keys in order.'
    },
    {
      question: 'How can you remove duplicate rows from ' + mainTable + ' based on \'' + secCol + '\'?',
      codeSnippet: mainTable,
      category: 'Data Cleaning',
      options: [
        { id: 'A', text: mainTable + '.drop_duplicates(subset=[\'' + secCol + '\'])' },
        { id: 'B', text: mainTable + '.unique(\'' + secCol + '\')' },
        { id: 'C', text: mainTable + '.remove_duplicates(\'' + secCol + '\')' },
        { id: 'D', text: mainTable + '[\'' + secCol + '\'].deduplicate()' }
      ],
      correctOption: 'A',
      explanation: 'drop_duplicates(subset=[...]) keeps the first occurrence of each unique key value in pandas.'
    }
  ];
}

/**
 * Parses full JSON or recovers complete question objects from partially truncated LLM output.
 */
function parseQuestionsFromAiReply(reply) {
  if (!reply || typeof reply !== 'string') return [];
  var clean = reply.replace(/```json/gi, '').replace(/```/g, '').trim();
  var jsonMatch = clean.match(/\{[\s\S]*\}/);
  var candidateJson = jsonMatch ? jsonMatch[0] : clean;

  try {
    var parsed = JSON.parse(candidateJson);
    if (parsed && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      return parsed.questions;
    }
    if (parsed && parsed.question && Array.isArray(parsed.options)) {
      return [parsed];
    }
  } catch (e) {}

  // Recover complete question objects if stream/output was truncated near the end
  var recovered = [];
  var qArrayIdx = clean.indexOf('"questions"');
  var scanStart = (qArrayIdx !== -1) ? clean.indexOf('[', qArrayIdx) : 0;
  if (scanStart < 0) scanStart = 0;

  var depth = 0;
  var objStart = -1;
  var inStr = false;
  var escaped = false;
  for (var i = scanStart; i < clean.length; i++) {
    var ch = clean[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        try {
          var item = JSON.parse(clean.slice(objStart, i + 1));
          if (item && item.question && Array.isArray(item.options)) {
            recovered.push(item);
          }
        } catch (e2) {}
        objStart = -1;
      } else if (depth < 0) {
        depth = 0;
        objStart = -1;
      }
    }
  }
  return recovered;
}

/**
 * Keeps code compact for fast prompt evaluation while preserving key context around targetLineNum.
 */
function focusCodeForPrompt(code, targetLineNum, maxChars) {
  if (!code || typeof code !== 'string') return '';
  if (code.length <= maxChars) return code;

  var lines = code.split('\n');
  var idx = Math.max(0, Math.min(lines.length - 1, (targetLineNum || lines.length) - 1));
  var headBudget = Math.floor(maxChars * 0.4);
  var tailStart = Math.max(0, idx - 18);
  var headPart = lines.slice(0, Math.min(tailStart, 22)).join('\n');
  if (headPart.length > headBudget) {
    headPart = headPart.substring(0, headBudget);
  }
  var tailPart = lines.slice(tailStart, Math.min(lines.length, idx + 12)).join('\n');
  if (headPart && tailPart) {
    return headPart + '\n# ... (middle lines omitted for brevity) ...\n' + tailPart;
  }
  return (tailPart || headPart).slice(0, maxChars);
}

/**
 * Checks whether a question text or its options reference any unfinished stub function.
 */
function questionMentionsStub(qObj, emptyPassFunctions) {
  if (!emptyPassFunctions || emptyPassFunctions.length === 0 || !qObj) return false;
  for (var s = 0; s < emptyPassFunctions.length; s++) {
    var stubRegex = new RegExp('\\b' + emptyPassFunctions[s] + '\\b');
    if (stubRegex.test(qObj.question) ||
        (qObj.codeSnippet && stubRegex.test(qObj.codeSnippet)) ||
        (qObj.options && qObj.options.some(function(o) { return stubRegex.test(o.text); }))) {
      return true;
    }
  }
  return false;
}

/**
 * Executes Python slice with a soft timeout so huge datasets do not stall Test me generation.
 */
function executePythonSliceWithTimeout(projectId, code, targetLineNum, targetFilename, clientFiles, timeoutMs) {
  var limit = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : 12000;
  return new Promise(function(resolve) {
    var done = false;
    var timer = setTimeout(function() {
      if (done) return;
      done = true;
      console.warn('[AI Service] Slice pre-check exceeded ' + limit + 'ms; proceeding with static table/code context.');
      resolve(null);
    }, limit);

    executePythonSlice(projectId, code, targetLineNum, targetFilename, clientFiles).then(function(res) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    }).catch(function() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/**
 * FEATURE 2: Test My Understanding ("Test me")
 * Generates an interactive multiple-choice question testing the student's code or practical extensions.
 * Strictly guarantees:
 *  1. Deduplication across batches (no question asked twice).
 *  2. Verified correct answer present in the options and marked properly.
 */
exports.getPredictOutputQuestion = function(projectId, userName, code, selection, previousQuestions, lineNumber, targetFilename, clientFiles) {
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

  // Load previous questions from MongoDB for cross-batch persistence
  var getDbPrevQuestions = new Promise(function(resolve) {
    try {
      if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        return resolve([]);
      }
      AiTutorLogModel.find({
        projectId: parseInt(projectId, 10),
        userName: userName || 'anonymous',
        action: 'predict_output'
      })
      .sort({ createdAt: -1 })
      .limit(40)
      .exec(function(err, logs) {
        if (err || !logs) return resolve([]);
        var qList = logs.map(function(l) { return l.responseSnippet; }).filter(Boolean);
        resolve(qList);
      });
    } catch (e) {
      resolve([]);
    }
  });

  var codePromise;
  if (!code || isLikelyNonPython(code)) {
    codePromise = getProjectFileContent(projectId, targetFilename);
    selection = '';
    lineNumber = null;
  } else {
    codePromise = Promise.resolve(code);
  }

  return Promise.all([codePromise, getDbPrevQuestions]).then(function(results) {
    code = results[0] || '';
    var dbPrevList = results[1] || [];
    var emptyPassFunctions = detectEmptyPassFunctions(code);

    // Combine previous questions from client + DB
    var allPreviousQuestions = [];
    var seenPrevNorm = {};
    previousQuestions.concat(dbPrevList).forEach(function(pq) {
      var n = normalizeQuestionText(pq);
      if (n && !seenPrevNorm[n]) {
        seenPrevNorm[n] = true;
        allPreviousQuestions.push(pq);
      }
    });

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

    // 1. RUN EXECUTION SLICE IN MANTRA (SOFT-CAPPED SO LARGE CSVs NEVER HANG TEST ME)
    return executePythonSliceWithTimeout(projectId, code, targetLineNum, targetFilename, clientFiles, 12000).then(function(sliceResult) {
      var tableInfo = extractTableContext(code, sliceResult);
      var isPandas = (tableInfo.tables.length > 0) || (code && /(?:import\s+pandas|from\s+pandas|pd\.)/.test(code)) ||
                     (sliceResult && sliceResult.eval_result && (sliceResult.eval_result.type === 'DataFrame' || sliceResult.eval_result.type === 'Series' || sliceResult.eval_result.type === 'DataFrameGroupBy'));

      var stubRuleBlock = emptyPassFunctions.length > 0
        ? ('- EXERCISE STUB RESTRICTION: Functions with only "pass" are unfinished stubs: ' + emptyPassFunctions.join(', ') +
           '. NEVER ask about their behavior, return values, or implementation.\n')
        : '';

      var systemPrompt = '';
      if (isPandas) {
        var mainTable = tableInfo.tables[0] || 'df';
        var mainCol = tableInfo.columns[0] || 'column_name';

        systemPrompt = 'You are a Python & Pandas educational assessment assistant in Codeboard.\n' +
          'Generate 3 concise, diverse multiple-choice questions for "Test me" strictly using the student\'s variables, tables (' + (tableInfo.tables.join(', ') || mainTable) + '), and columns (' + (tableInfo.columns.join(', ') || mainCol) + ').\n' +
          'RULES:\n' +
          '- Cover distinct categories (Filtering, Sorting, Adding Columns, Grouping/Aggregating, Selecting Columns).\n' +
          '- NEVER repeat or rephrase items in PREVIOUS QUESTIONS; avoid mental arithmetic.\n' +
          stubRuleBlock +
          '- Provide 4 choices (A, B, C, D) with exactly ONE correctOption and a brief 1-sentence explanation.\n' +
          'Output STRICTLY compact single-line valid JSON (no indentation/markdown):\n' +
          '{"questions":[{"question":"How can you filter ' + mainTable + ' where ' + mainCol + ' > 100?","codeSnippet":"' + mainTable + '","category":"Filtering Data","options":[{"id":"A","text":"' + mainTable + '[' + mainTable + '[\'' + mainCol + '\'] > 100]"},{"id":"B","text":"' + mainTable + '.filter(\'' + mainCol + '\' > 100)"},{"id":"C","text":"' + mainTable + '.where(\'' + mainCol + '\' > 100)"},{"id":"D","text":"' + mainTable + '.select(' + mainTable + '[\'' + mainCol + '\'] > 100)"}],"correctOption":"A","explanation":"Boolean indexing df[condition] selects matching rows in pandas."}]}';
      } else {
        var fnMatches = (code || '').match(/def\s+([a-zA-Z_]\w*)/g);
        var fnNames = fnMatches ? fnMatches.map(function(m) { return m.replace(/^def\s+/, '').trim(); }) : [];
        var activeFnNames = fnNames.filter(function(fn) { return emptyPassFunctions.indexOf(fn) === -1; });
        var mainFn = activeFnNames[0] || 'the function';

        var varMatches = (code || '').match(/\b([a-zA-Z_]\w*)\s*=/g);
        var varNames = varMatches ? varMatches.map(function(m) { return m.replace(/\s*=$/, '').trim(); }).filter(function(v) { return ['def', 'if', 'for', 'while', 'import', 'from', 'class'].indexOf(v) === -1; }) : [];
        var mainVar = varNames[0] || 'data';

        systemPrompt = 'You are a Python educational assessment assistant in Codeboard.\n' +
          'Generate 3 concise, diverse multiple-choice questions strictly based on the student\'s Python ' +
          (activeFnNames.length > 0 ? ('functions (' + activeFnNames.join(', ') + ') and ') : '') + 'variables (' + (varNames.join(', ') || mainVar) + ').\n' +
          'RULES:\n' +
          '- NEVER mention DataFrame, pandas, or variables absent from this code.\n' +
          '- Cover distinct Python categories (Return Values, Control Flow, Loops, Edge Cases, Modifications).\n' +
          '- NEVER repeat or rephrase items in PREVIOUS QUESTIONS; avoid mental arithmetic.\n' +
          stubRuleBlock +
          '- Provide 4 choices (A, B, C, D) with exactly ONE correctOption and a brief 1-sentence explanation.\n' +
          'Output STRICTLY compact single-line valid JSON (no indentation/markdown):\n' +
          '{"questions":[{"question":"How can you modify ' + mainFn + ' to return the index when found?","codeSnippet":"' + mainFn + '","category":"Function Modification","options":[{"id":"A","text":"Use enumerate() in the loop and return the index"},{"id":"B","text":"Return True + 1"},{"id":"C","text":"Return len(collection)"},{"id":"D","text":"Replace the loop with while True"}],"correctOption":"A","explanation":"enumerate() yields (index, item) pairs so you can return the matching index."}]}';
      }

      var focusedCode = focusCodeForPrompt(code, targetLineNum, 1300);
      var userPrompt = '--- STUDENT CODE ---\n```python\n' + focusedCode + '\n```\n\n';

      if (emptyPassFunctions.length > 0) {
        userPrompt += '--- UNFINISHED STUBS (DO NOT ASK ABOUT) ---\n' + emptyPassFunctions.join(', ') + '\n\n';
      }

      if (isPandas && tableInfo.tables.length > 0) {
        userPrompt += '--- DETECTED TABLES & COLUMNS ---\n' +
          '- Tables: ' + tableInfo.tables.join(', ') + '\n' +
          (tableInfo.columns.length ? ('- Columns: ' + tableInfo.columns.join(', ') + '\n') : '') + '\n';
      }

      if (sliceResult && sliceResult.eval_result && sliceResult.eval_result.preview) {
        userPrompt += '--- RUNTIME PREVIEW ---\n' +
          '- Evaluated Object: ' + sliceResult.eval_result.type + ' (' + sliceResult.eval_result.summary + ')\n' +
          sliceResult.eval_result.preview.substring(0, 260) + '\n\n';
      }

      if (selection && typeof selection === 'string' && selection.trim().length > 3) {
        userPrompt += 'Selected line: "' + selection.trim() + '".\n\n';
      }

      if (allPreviousQuestions.length > 0) {
        userPrompt += '--- PREVIOUS QUESTIONS (DO NOT REPEAT ANY SIMILAR QUESTION) ---\n- ' + allPreviousQuestions.slice(-15).join('\n- ') + '\n' +
          'Ask about different tables, columns, or operations (e.g. grouping, merging, adding columns, aggregation, missing values) not yet tested.\n\n';
      }

      userPrompt += 'Generate 3 short, distinct multiple-choice questions as compact single-line JSON (no indentation). Keep fields brief.';

      var messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ];

      var dynamicPool = isPandas ? generatePandasQuestions(code, tableInfo) : generateGeneralPythonQuestions(code, targetFilename, emptyPassFunctions);

      return queryOllama(messages, 0.4, 1, null, {
        maxTokens: 520,
        timeoutMs: 75000,
        idleTimeoutMs: 35000,
        retryOnTimeout: false
      }).catch(function(aiErr) {
        console.warn('[AI Service] Ollama predictOutput failed (' + (aiErr && aiErr.message) + '), checking dynamic fallback pool...');
        return { _aiError: aiErr };
      }).then(function(reply) {
        var aiErr = (reply && reply._aiError) ? reply._aiError : null;
        var rawList = (!aiErr && typeof reply === 'string') ? parseQuestionsFromAiReply(reply) : [];

        // 1. Sanitize, validate options, ensure correct answer, and filter duplicates against previous and current-batch questions
        var acceptedQuestions = [];
        var acceptedTexts = [];
        var seenNormInBatch = {};

        for (var i = 0; i < rawList.length; i++) {
          var sanitized = sanitizeQuestionOptionsAndAnswer(rawList[i]);
          if (!sanitized) continue;

          if (questionMentionsStub(sanitized, emptyPassFunctions)) {
            console.log('[AI Service] Discarding question mentioning exercise stub function: ' + sanitized.question);
            continue;
          }

          var norm = normalizeQuestionText(sanitized.question);
          if (!norm || seenNormInBatch[norm]) continue;
          if (isQuestionInList(sanitized.question, acceptedTexts)) continue;
          if (isQuestionInList(sanitized.question, allPreviousQuestions)) continue;

          seenNormInBatch[norm] = true;
          acceptedTexts.push(sanitized.question);
          acceptedQuestions.push(sanitized);
        }

        // 2. Fill remaining slots (up to 6 questions) from dynamic question pool with guaranteed non-duplicates
        for (var k = 0; k < dynamicPool.length && acceptedQuestions.length < 6; k++) {
          var candidate = sanitizeQuestionOptionsAndAnswer(dynamicPool[k]);
          if (!candidate) continue;
          if (questionMentionsStub(candidate, emptyPassFunctions)) continue;

          var cNorm = normalizeQuestionText(candidate.question);
          if (seenNormInBatch[cNorm]) continue;
          if (isQuestionInList(candidate.question, acceptedTexts)) continue;
          if (isQuestionInList(candidate.question, allPreviousQuestions)) continue;

          seenNormInBatch[cNorm] = true;
          acceptedTexts.push(candidate.question);
          acceptedQuestions.push(candidate);
        }

        // 3. Fallback safeguard: ensure at least one valid question if pool was exhausted
        if (acceptedQuestions.length === 0) {
          for (var dp = 0; dp < dynamicPool.length; dp++) {
            var fallbackCand = sanitizeQuestionOptionsAndAnswer(dynamicPool[dp]);
            if (fallbackCand && !questionMentionsStub(fallbackCand, emptyPassFunctions)) {
              acceptedQuestions.push(fallbackCand);
              break;
            }
          }
        }

        if (acceptedQuestions.length === 0) {
          throw (aiErr || new Error('Failed to generate questions'));
        }

        // Log all generated questions so future batches persist them across reloads
        acceptedQuestions.forEach(function(q) {
          logInteraction(projectId, userName, 'predict_output', 3, 'none', targetCode, q.question);
        });

        var firstQ = acceptedQuestions[0];
        return {
          question: firstQ.question,
          codeSnippet: firstQ.codeSnippet,
          category: firstQ.category || 'General',
          options: firstQ.options,
          correctOption: firstQ.correctOption,
          explanation: firstQ.explanation,
          questions: acceptedQuestions
        };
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
  var isPandas = (tableInfo.tables.length > 0) || (code && /(?:import\s+pandas|from\s+pandas|pd\.)/.test(code));
  var mainTable = tableInfo.tables[0] || (tableInfo.tables.length ? tableInfo.tables[0] : 'df');

  var systemPrompt;
  if (isPandas) {
    systemPrompt = 'You are a computer science professor conducting a comprehension quiz on student code. ' +
      'Analyze the provided code and generate 3 thought-provoking comprehension questions strictly about their code or practical extensions to it. ' +
      'The 3 questions MUST cover:\n' +
      '1. Existing Code Logic & Data Structures (what does this approach do with ' + mainTable + '?)\n' +
      '2. Practical Extension: Adding Rows or Columns (how would you add another column or new rows to ' + mainTable + '?)\n' +
      '3. Practical Extension: Filtering, Sorting, or Aggregating (how would you filter or sort ' + mainTable + ' based on different conditions?)\n';
  } else {
    var fnMatches = (code || '').match(/def\s+([a-zA-Z_]\w*)/g);
    var fnNames = fnMatches ? fnMatches.map(function(m) { return m.replace(/^def\s+/, '').trim(); }) : [];
    var emptyPassFunctions = detectEmptyPassFunctions(code);
    var activeFnNames = fnNames.filter(function(fn) { return emptyPassFunctions.indexOf(fn) === -1; });
    var mainFn = activeFnNames[0] || 'the implementation';

    systemPrompt = 'You are a computer science professor conducting a comprehension quiz on student code. ' +
      'Analyze the provided code and generate 3 thought-provoking comprehension questions strictly about their code or practical extensions to it. ';
    if (emptyPassFunctions.length > 0) {
      systemPrompt += 'NOTE: The following functions are unfinished exercise stubs containing only "pass": ' + emptyPassFunctions.join(', ') + '. Do NOT quiz on these unfinished stubs or reveal how to implement them. Focus on completed code, active variables, and overall program structure.\n';
    }
    systemPrompt += 'The 3 questions MUST cover:\n' +
      '1. Algorithm & Code Logic (how does ' + mainFn + ' work, and why was this control flow chosen?)\n' +
      '2. Time and Space Complexity (what is the big-O runtime of this code as input size scales?)\n' +
      '3. Edge Cases & Robustness (how does the code handle empty collections, boundary values, or missing items?)\n';
  }

  systemPrompt += 'Output STRICTLY valid JSON with no markdown wrapping matching this structure:\n' +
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
    '      "category": "Complexity / Extension",\n' +
    '      "question": "Question text...",\n' +
    '      "hint": "Think about runtime scaling or modifications..."\n' +
    '    },\n' +
    '    {\n' +
    '      "id": 3,\n' +
    '      "category": "Edge Cases & Robustness",\n' +
    '      "question": "Question text...",\n' +
    '      "hint": "Consider boundary inputs or empty data..."\n' +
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
function executePythonSlice(projectId, code, lineNumber, targetFilename, clientFiles) {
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
      if (clientFiles && Array.isArray(clientFiles) && clientFiles.length > 0) {
        for (var c = 0; c < clientFiles.length; c++) {
          var cName = (clientFiles[c].filename || '').replace(/^\/+/, '');
          if ((cName === targetFilename || cName.endsWith('/' + targetFilename)) && clientFiles[c].content && !isLikelyNonPython(clientFiles[c].content)) {
            code = clientFiles[c].content;
            break;
          }
        }
      }
      if ((!code || isLikelyNonPython(code)) && prj.fileSet) {
        var visibleFiles = projectSrv.partitionFilesByVisibility(prj.fileSet).visible;
        for (var i = 0; i < visibleFiles.length; i++) {
          if (visibleFiles[i].filename === targetFilename && visibleFiles[i].content && !isLikelyNonPython(visibleFiles[i].content)) {
            code = visibleFiles[i].content;
            break;
          }
        }
        if (!code || isLikelyNonPython(code)) {
          for (var j = 0; j < visibleFiles.length; j++) {
            if (visibleFiles[j].filename === 'main.py' && visibleFiles[j].content) {
              code = visibleFiles[j].content;
              targetFilename = 'main.py';
              break;
            }
          }
        }
      }
    }

    if (!code) return null;

    var bundle = buildMantraProjectFiles(prj, targetFilename, code, clientFiles, {
      forceCodeOverride: true
    });
    var files = bundle.files;
    var cleanTarget = bundle.cleanTarget;
    var targetPath = bundle.targetPath;

    files.push({
      filename: 'Root/codeboard.json',
      content: JSON.stringify({ MainFileForRunning: 'cobo_slice_runner.py' })
    });

    var runnerPy = [
      'import sys',
      'import os',
      'import json',
      'import warnings',
      'import ast',
      'import io',
      '',
      buildPythonEnvPreamble(),
      'def _extract_target_var(stmt_src):',
      '    try:',
      '        tree = ast.parse(stmt_src)',
      '        if len(tree.body) == 1 and isinstance(tree.body[0], (ast.Assign, ast.AugAssign, ast.AnnAssign)):',
      '            node = tree.body[0]',
      '            target = node.targets[0] if isinstance(node, ast.Assign) else node.target',
      '            while isinstance(target, (ast.Attribute, ast.Subscript)):',
      '                target = target.value',
      '            if isinstance(target, ast.Name):',
      '                return target.id',
      '    except Exception:',
      '        pass',
      '    return None',
      '',
      'def inspect_obj(val):',
      '    tname = type(val).__name__',
      '    if tname == "DataFrame" and hasattr(val, "shape"):',
      '        return {',
      '            "type": "DataFrame",',
      '            "shape": list(val.shape),',
      '            "columns": [str(c) for c in val.columns],',
      '            "summary": f"DataFrame ({val.shape[0]} rows × {val.shape[1]} cols)",',
      '            "preview": val.head(5).to_string()',
      '        }',
      '    if tname == "Series":',
      '        return {',
      '            "type": "Series",',
      '            "shape": [len(val)],',
      '            "dtype": str(val.dtype),',
      '            "summary": f"Series ({len(val)} items, dtype: {val.dtype})",',
      '            "preview": val.head(5).to_string()',
      '        }',
      '    if tname == "DataFrameGroupBy":',
      '        return {',
      '            "type": "DataFrameGroupBy",',
      '            "summary": "DataFrameGroupBy object (grouped data ready for aggregation operations such as .mean(), .sum(), etc.)"',
      '        }',
      '    if tname in ("list", "dict", "set", "tuple"):',
      '        return {',
      '            "type": tname,',
      '            "length": len(val),',
      '            "summary": f"{tname} with {len(val)} items: " + repr(val)[:150]',
      '        }',
      '    return {',
      '        "type": tname,',
      '        "summary": repr(val)[:200]',
      '    }',
      '',
      'script_dir = os.path.dirname(os.path.abspath(__file__))',
      'project_dir = os.getcwd()',
      'target_rel = ' + JSON.stringify(cleanTarget),
      'target_abs_path = os.path.abspath(os.path.join(script_dir, target_rel))',
      'if not os.path.isfile(target_abs_path):',
      '    cand_path = os.path.abspath(os.path.join(project_dir, ' + JSON.stringify(targetPath) + '))',
      '    if os.path.isfile(cand_path):',
      '        target_abs_path = cand_path',
      'target_dir = os.path.dirname(target_abs_path)',
      '',
      'for p in (target_dir, script_dir, project_dir):',
      '    if p and p not in sys.path:',
      '        sys.path.insert(0, p)',
      '',
      'setup_cobo_environment(script_dir, project_dir, target_dir)',
      '',
      'target_line_idx = ' + lineNumber,
      'with open(target_abs_path, "r", encoding="utf-8", errors="replace") as f:',
      '    lines = f.readlines()',
      'prefix = "".join(lines[:max(0, target_line_idx - 1)])',
      'last_line = lines[target_line_idx - 1].strip() if target_line_idx <= len(lines) else ""',
      'g = {"__name__": "__main__", "__file__": target_abs_path}',
      'res = {}',
      'prefix_warnings = []',
      'line_warnings = []',
      'line_stderr_text = ""',
      'try:',
      '    if prefix.strip():',
      '        with warnings.catch_warnings(record=True) as w_pref:',
      '            warnings.simplefilter("default")',
      '            exec(compile(prefix, target_abs_path, "exec"), g)',
      '            for w_item in w_pref:',
      '                w_msg = f"{w_item.category.__name__}: {str(w_item.message).strip()}"',
      '                if w_msg not in prefix_warnings:',
      '                    prefix_warnings.append(w_msg)',
      '    old_stderr = sys.stderr',
      '    line_err_buf = io.StringIO()',
      '    with warnings.catch_warnings(record=True) as w_line:',
      '        warnings.simplefilter("always")',
      '        sys.stderr = line_err_buf',
      '        try:',
      '            try:',
      '                eval_val = eval(last_line, g)',
      '                res["eval_result"] = inspect_obj(eval_val)',
      '            except SyntaxError:',
      '                exec(compile(last_line, target_abs_path, "exec"), g)',
      '                var_name = _extract_target_var(last_line)',
      '                if var_name and var_name in g:',
      '                    res["eval_result"] = inspect_obj(g[var_name])',
      '                    res["assigned_var"] = var_name',
      '                else:',
      '                    res["eval_result"] = {"type": "statement", "summary": "Statement executed successfully"}',
      '        finally:',
      '            sys.stderr = old_stderr',
      '            line_stderr_text = line_err_buf.getvalue().strip()',
      '            for w_item in w_line:',
      '                w_msg = f"{w_item.category.__name__}: {str(w_item.message).strip()}"',
      '                if w_msg not in line_warnings:',
      '                    line_warnings.append(w_msg)',
      'except Exception as e:',
      '    res["eval_error"] = f"{type(e).__name__}: {str(e)}"',
      '',
      'if line_warnings:',
      '    res["warnings"] = line_warnings',
      'if prefix_warnings:',
      '    res["prefix_warnings"] = prefix_warnings',
      'if line_stderr_text:',
      '    res["line_stderr"] = line_stderr_text',
      '',
      'sys.stdout.flush()',
      'sys.stderr.flush()',
      'print("<<<COBO_SLICE_RESULT>>>")',
      'print(json.dumps(res))',
      'print("<<<END_COBO_SLICE_RESULT>>>")'
    ].join('\n');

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
exports.runAndExplain = function(projectId, userName, code, output, variables, selection, lineNumber, isSelection, targetFilename, clientFiles) {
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
      return executePythonSlice(projectId, code, lineNumber, targetFilename, clientFiles).then(function(sliceResult) {
      var lineWarnings = [];
      if (sliceResult && Array.isArray(sliceResult.warnings)) {
        sliceResult.warnings.forEach(function(w) {
          if (w && lineWarnings.indexOf(w) === -1) lineWarnings.push(w);
        });
      }
      if (sliceResult && typeof sliceResult.line_stderr === 'string' && sliceResult.line_stderr.trim()) {
        var trimmedStderr = sliceResult.line_stderr.trim();
        if (hasErrorOrWarning(trimmedStderr) && lineWarnings.indexOf(trimmedStderr) === -1) {
          lineWarnings.push(trimmedStderr);
        }
      }

      var lineError = (sliceResult && sliceResult.eval_error) ? sliceResult.eval_error : '';
      var hasLineError = Boolean(lineError);
      var hasLineWarning = !hasLineError && lineWarnings.length > 0;
      var lineErrorType = hasLineError
        ? extractErrorType(lineError)
        : (hasLineWarning ? extractErrorType(lineWarnings.join('\n')) : 'none');

      var systemPrompt = 'You are a skilled educational programming instructor for Python.\n' +
        'Explain the selected line of code in the context of the student\'s program.\n' +
        'CRITICAL RULES:\n' +
        '1. USE VERIFIED RUNTIME EXECUTION DATA: The code up to this line has been executed in the sandboxed runtime. ' +
        'If the evaluated result is a DataFrame, Series, or specific structure, explain that exact object and what it contains. ' +
        'NEVER state that the line returns None or guess incorrectly.\n' +
        '2. Explain what this line does, its inputs, operations, and resulting value/state.\n' +
        '3. FORMAT REQUIREMENT: Break your explanation into 3-5 short lines or bullet points (maximum 1-2 sentences per line). NEVER write one long continuous paragraph.\n' +
        '4. Keep explanations clear, pedagogical, and direct.';

      if (hasLineWarning) {
        var lineWarnGuidance = buildWarningGuidance(lineErrorType, selection, lineWarnings.join('\n'));
        systemPrompt += '\n5. RUNTIME WARNING DETECTED (' + lineErrorType + '):\n' +
          '   - Executing this target line emitted a runtime warning (`' + lineErrorType + '`). You MUST explicitly address this warning in a dedicated bullet point.\n' +
          lineWarnGuidance.lineRule;
      } else if (hasLineError) {
        systemPrompt += '\n5. RUNTIME ERROR DETECTED (' + lineErrorType + '):\n' +
          '   - Executing up to this target line failed with `' + lineErrorType + '`. You MUST explain why the error occurred and how to fix it cleanly.';
      }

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
        if (hasLineWarning) {
          userPrompt += '- Runtime Warning emitted by THIS target line (' + lineErrorType + '):\n' + lineWarnings.join('\n') + '\n';
        }
        if (sliceResult.eval_error) {
          userPrompt += '- Runtime Error encountered at this line: ' + sliceResult.eval_error + '\n';
        }
        if (sliceResult.stdout && sliceResult.stdout.trim().length > 0) {
          var stdoutText = sliceResult.stdout.trim();
          if (stdoutText.length > 300) {
            stdoutText = '...' + stdoutText.substring(stdoutText.length - 300);
          }
          userPrompt += '- Console output produced before/during slice: ' + stdoutText + '\n';
        }
        userPrompt += '\n';
      }

      userPrompt += hasLineWarning
        ? ('--- INSTRUCTION ---\nExplain what this specific line does, its evaluated result, the `' + lineErrorType + '` warning it triggers, and how to fix the warning across several short lines.')
        : '--- INSTRUCTION ---\nExplain what this specific line does in the context of the program and its evaluated result across several short lines.';

      var messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ];

      return queryOllama(messages, 0.2).then(function(reply) {
        logInteraction(projectId, userName, 'explain_selected_line', 3, lineErrorType, selection, reply);
        return {
          explanation: reply,
          isSelection: true,
          hasError: hasLineError,
          isWarning: hasLineWarning,
          errorType: lineErrorType,
          warnings: lineWarnings,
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
      : executeFullProgram(projectId, code, targetFilename, clientFiles);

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
          return verifyScaffoldInSandbox(projectId, code, targetFilename, reply, clientFiles);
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
        var warnGuidance = buildWarningGuidance(warnType, code, actualOutput);
        var warnSystemPrompt = 'You are a skilled educational programming instructor for Python.\n' +
          'The student clicked "Run All Code". The program ran completely to the end without crashing or errors, but Python/pandas issued a library WARNING (' + warnType + ').\n' +
          'CRITICAL RULES:\n' +
          '1. The code executed COMPLETELY to the end. Do NOT claim any statement crashed, failed, or was used incorrectly.\n' +
          warnGuidance.systemRules +
          '3. Walk through the execution and address the warning across several short lines under 3 clean sections:\n' +
          '   - **Execution Walkthrough**: 2-3 short bullet points tracing what the program did and printed.\n' +
          '   - **The Warning (' + warnType + ')**: 1-2 short lines explaining what the warning means.\n' +
          warnGuidance.howToAddressSection +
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
          return verifyScaffoldInSandbox(projectId, code, targetFilename, reply, clientFiles);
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

  // Programming / CS keywords override (English & Hebrew)
  var hasCodingKeywords = /\b(python|code|program|coding|script|function|def |class |import |dataframe|pandas|numpy|loop|list|dict|variable|bug|error|exception|terminal|syntax|run|compile|git|algorithm|sql|css|html|javascript|java|c\+\+|describe|mean|groupby|head|tail|assign|method|module|package)\b/i.test(text) ||
    /(קוד|פייתון|תכנות|תוכנית|פונקציה|לולאה|רשימה|מילון|טבלה|עמודה|שורה|שגיאה|באג|קובץ|פלט|משתנה|תרגיל|מטלה|מחרוזת|מערך|רקורסיה)/.test(msg);
  if (hasCodingKeywords) return false;

  // Clear off-topic non-programming patterns (English & Hebrew)
  var offTopicRegex = /\b(dating|date|dates|relationship|relationships|romance|romantic|boyfriend|girlfriend|crush|tinder|breakup|dinner|recipe|recipes|cook|cooking|meal|food|restaurant|movie|movies|song|songs|music|weather|horoscope|zodiac|politics|president|election|life advice|stressed about (dating|life|work|relationship)|mental health|therapy|therapist)\b/i;
  var hebrewOffTopicRegex = /(דייט|דייטים|זוגיות|אהבה|רומנטיקה|מתכון|מתכונים|ארוחת ערב|בישול|מסעדה|מזג אוויר|הורוסקופ|פוליטיקה|בחירות|סרטים|מוזיקה|ייעוץ זוגי)/;

  return offTopicRegex.test(text) || hebrewOffTopicRegex.test(msg);
}

/**
 * Queries the selected model and automatically retries once if stray foreign scripts appear.
 */
function queryChatWithLanguageGuard(messages, temperature, modelOverride, isHebrewChat) {
  return queryOllama(messages, temperature, 2, modelOverride).then(function(reply) {
    if (!hasScriptContamination(reply)) {
      return reply;
    }
    console.warn('[chatWithTutor] Detected script contamination in response, retrying with strict language rule...');
    var retryMessages = messages.slice();
    retryMessages.push({ role: 'assistant', content: reply });
    retryMessages.push({
      role: 'user',
      content: isHebrewChat
        ? 'Your previous reply mixed non-Hebrew characters or foreign words. Rewrite your entire reply strictly in clean, natural Hebrew (keep only Python code/identifiers in English). Do not use any Russian, Polish, Arabic, or Chinese characters.'
        : 'Your previous reply contained stray foreign-script characters. Rewrite your entire reply strictly in clean English (and Python code).'
    });
    return queryOllama(retryMessages, 0.1, 1, modelOverride).then(function(retriedReply) {
      return hasScriptContamination(retriedReply) ? sanitizeContaminatedText(retriedReply) : retriedReply;
    }).catch(function() {
      return sanitizeContaminatedText(reply);
    });
  });
}

/**
 * Interactive Conversational Socratic Chat
 */
exports.chatWithTutor = function(projectId, userName, code, errorOutput, history, userMessage, targetFilename) {
  var isHebrewChat = containsHebrew(userMessage);
  if (!isHebrewChat && userMessage && !/[A-Za-z]/.test(userMessage) && Array.isArray(history)) {
    for (var hi = history.length - 1; hi >= 0; hi--) {
      if (history[hi] && history[hi].role === 'user' && containsHebrew(history[hi].content)) {
        isHebrewChat = true;
        break;
      }
    }
  }

  if (isOffTopicQuery(userMessage)) {
    var politeDecline = isHebrewChat
      ? 'אני המדריך שלך לתכנות, וכאן כדי לעזור לך בקוד Python ובמושגים במדעי המחשב! בוא נחזור למטלה שלך — על איזה חלק בתוכנית תרצה לעבוד?'
      : "I am your programming tutor, here to help with your Python code and computer science concepts! Let's focus back on your assignment—what part of your program would you like to work on?";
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
      '- When discussing code, never hand over the full final solution directly; guide the student with conceptual clues, questions, and analogies.\n' +
      'LANGUAGE RULE:\n' +
      (isHebrewChat
        ? '- The student is writing in Hebrew. Respond strictly in clear, natural, grammatical Hebrew.\n' +
          '- Keep Python syntax, code blocks, library/method names, and identifiers (such as `pandas`, `DataFrame`, `columns`) in English.\n' +
          '- NEVER mix characters or words from Russian/Cyrillic, Polish, Arabic, Chinese, or any other language.\n' +
          '- If declining an off-topic question, decline politely in Hebrew.'
        : '- Respond in clear, natural English matching the student\'s language.');

    var messages = [{ role: 'system', content: systemPrompt }];

    // Context injection
    var contextMsg = 'Current student code:\n```python\n' + (code || '') + '\n```';
    if (errorOutput && errorOutput.trim().length > 0) {
      contextMsg += '\n\nRecent terminal/error output:\n```\n' + errorOutput + '\n```';
    }
    messages.push({ role: 'user', content: contextMsg });
    messages.push({ role: 'assistant', content: 'I have examined your code and output. What would you like to explore or understand better?' });

    // Add conversation history if provided (avoid duplicating the latest userMessage if client already appended it)
    if (Array.isArray(history)) {
      var histLen = history.length;
      if (histLen > 0 && history[histLen - 1] && history[histLen - 1].role === 'user' && history[histLen - 1].content === userMessage) {
        histLen = histLen - 1;
      }
      for (var i = 0; i < histLen; i++) {
        if (history[i] && history[i].role && history[i].content) {
          messages.push({ role: history[i].role, content: history[i].content });
        }
      }
    }

    messages.push({ role: 'user', content: userMessage });

    var chatModel = isHebrewChat ? AI_HEBREW_MODEL : AI_MODEL;
    var chatTemp = isHebrewChat ? 0.25 : 0.4;

    return queryChatWithLanguageGuard(messages, chatTemp, chatModel, isHebrewChat).then(function(reply) {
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

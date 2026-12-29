'use strict';

var aiService = require('../services/aiService.js');

function getUsername(req) {
  if (req.user && req.user.username) return req.user.username;
  if (req.session && req.session.username) return req.session.username;
  if (req.session && req.session.ltiUserId) return 'lti_' + req.session.ltiUserId;
  return 'anonymous';
}

/**
 * 1. Hint Ladder (Pedagogical Error Diagnosis)
 * POST /api/projects/:projectId/ai/hint-ladder
 * Body: { code: string, errorOutput: string, variables: array, level: 1|2|3 }
 */
exports.hintLadder = function(req, res) {
  var projectId = req.params.projectId;
  var userName = getUsername(req);
  var code = req.body.code || '';
  var errorOutput = req.body.errorOutput || '';
  var variables = req.body.variables || [];
  var level = parseInt(req.body.level, 10) || 3;
  var targetFilename = req.body.targetFilename || 'main.py';
  var runCompletedCleanly = !!req.body.runCompletedCleanly;
  var forceRecheck = !!req.body.forceRecheck || !!req.body.recheck;
  var useExistingOutput = !!req.body.useExistingOutput;
  var files = req.body.files || [];

  aiService.getHintLadder(projectId, userName, code, errorOutput, variables, level, targetFilename, runCompletedCleanly, forceRecheck, files, useExistingOutput)
    .then(function(result) {
      res.json(result);
    })
    .catch(function(err) {
      console.error('[aiCtrl.hintLadder] Error:', err);
      res.status(500).json({ error: 'Failed to generate hint: ' + err.message });
    });
};

/**
 * 2. Predict the Output (Reverse Questioning)
 * POST /api/projects/:projectId/ai/predict-output
 * Body: { code: string, selection: string }
 */
exports.predictOutput = function(req, res) {
  if (req && typeof req.setTimeout === 'function') req.setTimeout(180000);
  if (res && typeof res.setTimeout === 'function') res.setTimeout(180000);

  var projectId = req.params.projectId;
  var userName = getUsername(req);
  var code = req.body.code || '';
  var selection = req.body.selection || '';
  var lineNumber = req.body.lineNumber;
  var previousQuestions = req.body.previousQuestions || [];
  var targetFilename = req.body.targetFilename || 'main.py';
  var clientFiles = Array.isArray(req.body.files) ? req.body.files : null;

  aiService.getPredictOutputQuestion(projectId, userName, code, selection, previousQuestions, lineNumber, targetFilename, clientFiles)
    .then(function(result) {
      res.json(result);
    })
    .catch(function(err) {
      console.error('[aiCtrl.predictOutput] Error:', err);
      res.status(500).json({ error: 'Failed to generate quiz question: ' + err.message });
    });
};

/**
 * 3. General Quiz Me (Whole Code Comprehension Defense)
 * POST /api/projects/:projectId/ai/quiz
 * Body: { code: string }
 */
exports.quiz = function(req, res) {
  var projectId = req.params.projectId;
  var userName = getUsername(req);
  var code = req.body.code || '';

  aiService.getQuizMeQuestions(projectId, userName, code)
    .then(function(result) {
      res.json(result);
    })
    .catch(function(err) {
      console.error('[aiCtrl.quiz] Error:', err);
      res.status(500).json({ error: 'Failed to generate quiz: ' + err.message });
    });
};

/**
 * Evaluate Student Answer for Quiz Question
 * POST /api/projects/:projectId/ai/quiz/evaluate
 * Body: { question: string, answer: string, code: string }
 */
exports.evaluateQuiz = function(req, res) {
  var projectId = req.params.projectId;
  var userName = getUsername(req);
  var question = req.body.question || '';
  var answer = req.body.answer || '';
  var code = req.body.code || '';

  aiService.evaluateQuizAnswer(projectId, userName, question, answer, code)
    .then(function(result) {
      res.json(result);
    })
    .catch(function(err) {
      console.error('[aiCtrl.evaluateQuiz] Error:', err);
      res.status(500).json({ error: 'Failed to evaluate answer: ' + err.message });
    });
};

/**
 * 4. Run and Explain (Whole Code Execution Trace or Slice Execution)
 * POST /api/projects/:projectId/ai/run-and-explain
 * Body: { code: string, output: string, variables: array, selection: string, lineNumber: number, isSelection: boolean, targetFilename: string }
 */
exports.runAndExplain = function(req, res) {
  var projectId = req.params.projectId;
  var userName = getUsername(req);
  var code = req.body.code || '';
  var output = req.body.output || '';
  var variables = req.body.variables || [];
  var selection = req.body.selection || '';
  var lineNumber = req.body.lineNumber || null;
  var isSelection = !!req.body.isSelection;
  var targetFilename = req.body.targetFilename || 'main.py';
  var files = req.body.files || [];

  aiService.runAndExplain(projectId, userName, code, output, variables, selection, lineNumber, isSelection, targetFilename, files)
    .then(function(result) {
      res.json(result);
    })
    .catch(function(err) {
      console.error('[aiCtrl.runAndExplain] Error:', err);
      res.status(500).json({ error: 'Failed to generate explanation: ' + err.message });
    });
};

/**
 * Interactive Conversational Chat with Tutor
 * POST /api/projects/:projectId/ai/chat
 * Body: { code: string, errorOutput: string, history: array, message: string }
 */
exports.chat = function(req, res) {
  var projectId = req.params.projectId;
  var userName = getUsername(req);
  var code = req.body.code || '';
  var errorOutput = req.body.errorOutput || '';
  var history = req.body.history || [];
  var message = req.body.message || '';
  var targetFilename = req.body.targetFilename || 'main.py';

  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'Message cannot be empty' });
  }

  aiService.chatWithTutor(projectId, userName, code, errorOutput, history, message, targetFilename)
    .then(function(result) {
      res.json(result);
    })
    .catch(function(err) {
      console.error('[aiCtrl.chat] Error:', err);
      res.status(500).json({ error: 'Failed to chat with tutor: ' + err.message });
    });
};

/**
 * -----------------------------------------------------------------
 * OWNER & TA ONLY: Analytics & Logging endpoints
 * Protected by mw.isValidProjectId, mw.isAuth, mw.isOwnerOrTa
 * -----------------------------------------------------------------
 */

/**
 * GET /api/projects/:projectId/ai/analytics
 * Returns summary stats, common errors, usage breakdown per student
 */
exports.getProjectAiAnalytics = function(req, res) {
  var projectId = req.params.projectId;

  aiService.getProjectAnalytics(projectId)
    .then(function(stats) {
      res.json(stats);
    })
    .catch(function(err) {
      console.error('[aiCtrl.getProjectAiAnalytics] Error:', err);
      res.status(500).json({ error: 'Failed to fetch analytics: ' + err.message });
    });
};

/**
 * GET /api/projects/:projectId/ai/logs
 * Returns list of recent log interactions
 */
exports.getProjectAiLogs = function(req, res) {
  var projectId = req.params.projectId;
  var limit = req.query.limit || 100;

  aiService.getProjectLogs(projectId, limit)
    .then(function(logs) {
      res.json(logs);
    })
    .catch(function(err) {
      console.error('[aiCtrl.getProjectAiLogs] Error:', err);
      res.status(500).json({ error: 'Failed to fetch logs: ' + err.message });
    });
};

/**
 * GET /api/projects/:projectId/ai/analytics/export
 * Downloads CSV of all student AI interactions
 */
exports.exportProjectAiAnalyticsCsv = function(req, res) {
  var projectId = req.params.projectId;

  aiService.exportProjectCsv(projectId)
    .then(function(csv) {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="ai_tutor_analytics_project_' + projectId + '.csv"');
      res.send(csv);
    })
    .catch(function(err) {
      console.error('[aiCtrl.exportProjectAiAnalyticsCsv] Error:', err);
      res.status(500).json({ error: 'Failed to export CSV: ' + err.message });
    });
};

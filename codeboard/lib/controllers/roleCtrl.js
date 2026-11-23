/**
 * Controller for managing project roles (Owner, TA, Student)
 * and instructor-level TA auto-assignment (Solution 1).
 */

'use strict';

var db = require('../models'),
  Promise = require('bluebird');

/**
 * Retrieves all project IDs where the given user is authorized as staff
 * (Owner, direct TA in ProjectsTAs, or auto-assigned TA via InstructorTas).
 * @param {number} userId
 * @returns {Promise<Array<number>>} Array of authorized project IDs
 */
var getAuthorizedProjectIdsForUser = function(userId) {
  var sql = 
    'SELECT DISTINCT pId FROM (' +
    '  SELECT ProjectId as pId FROM ProjectsOwners WHERE UserId = ? ' +
    '  UNION ' +
    '  SELECT ProjectId as pId FROM ProjectsTAs WHERE UserId = ? ' +
    '  UNION ' +
    '  SELECT po.ProjectId as pId FROM ProjectsOwners po ' +
    '  INNER JOIN InstructorTas it ON po.UserId = it.instructorId ' +
    '  WHERE it.taId = ?' +
    ') as authorizedProjects';

  return db.sequelize.query(sql, { replacements: [userId, userId, userId], raw: true })
    .then(function(res) {
      var rows = (Array.isArray(res) && Array.isArray(res[0])) ? res[0] : res;
      return (rows || []).map(function(r) { return r.pId; });
    });
};

/**
 * Masks a private email address (e.g. "rotem@mail.tau.ac.il" -> "ro***@mail.tau.ac.il")
 * so user search does not leak raw private email addresses.
 */
var maskEmail = function(email) {
  if (!email || typeof email !== 'string') return '';
  var parts = email.split('@');
  if (parts.length !== 2) return '';
  var local = parts[0];
  var domain = parts[1];
  if (local.length <= 2) {
    return local.charAt(0) + '***@' + domain;
  }
  return local.substring(0, 2) + '***@' + domain;
};

/**
 * Checks whether the user is authorized as course staff (TA or Course Instructor)
 * so that regular students who merely created a personal sandbox project cannot access role management or user search.
 * @param {number} userId
 * @returns {Promise<boolean>}
 */
var canUserManageAnyRoles = function(userId) {
  var sql = 
    'SELECT 1 as val FROM (' +
    '  SELECT UserId FROM ProjectsTAs WHERE UserId = ? ' +
    '  UNION ' +
    '  SELECT it.taId as UserId FROM InstructorTas it WHERE it.taId = ? ' +
    '  UNION ' +
    '  SELECT it.instructorId as UserId FROM InstructorTas it WHERE it.instructorId = ? ' +
    '  UNION ' +
    '  SELECT po.UserId FROM ProjectsOwners po INNER JOIN ProjectsTAs pt ON po.ProjectId = pt.ProjectId WHERE po.UserId = ? ' +
    ') as auth LIMIT 1';

  return db.sequelize.query(sql, { replacements: [userId, userId, userId, userId], raw: true })
    .then(function(res) {
      var rows = (Array.isArray(res) && Array.isArray(res[0])) ? res[0] : res;
      return !!(rows && rows.length > 0);
    });
};

/**
 * Searches users by username or email.
 * Route: GET /api/roles/users?q=...
 * Only verified course staff (Instructors and TAs) can search users for role assignment.
 */
var searchUsers = function(req, res) {
  var query = req.query.q ? req.query.q.trim() : '';

  if (!query || query.length < 2) {
    return res.json(200, { users: [] });
  }

  var currentUserId = req.user.id;

  // Verify that the current user is verified course staff
  canUserManageAnyRoles(currentUserId)
    .then(function(canManage) {
      if (!canManage) {
        return res.json(403, { msg: 'Forbidden: Only course staff can search users for role assignment.', users: [] });
      }

      var likeQuery = '%' + query + '%';

      return db.User.findAll({
        where: db.Sequelize.or(
          { username: { like: likeQuery } },
          { email: { like: likeQuery } },
          { emailPublic: { like: likeQuery } }
        ),
        attributes: ['id', 'username', 'email', 'emailPublic', 'name', 'imageUrl'],
        limit: 20
      })
      .then(function(users) {
        if (!users || users.length === 0) {
          return res.json(200, { users: [] });
        }

        var userIds = users.map(function(u) { return u.id; });

        // Check which of these users are already designated as Instructor TAs for current user
        return db.InstructorTa.findAll({
          where: {
            instructorId: currentUserId,
            taId: { in: userIds }
          }
        })
        .then(function(instructorTas) {
          var instructorTaMap = {};
          (instructorTas || []).forEach(function(it) {
            instructorTaMap[it.taId] = true;
          });

          var result = users.map(function(u) {
            var safeEmail = u.emailPublic ? u.emailPublic : maskEmail(u.email);
            return {
              id: u.id,
              username: u.username,
              email: safeEmail,
              name: u.name,
              imageUrl: u.imageUrl,
              isInstructorTa: !!instructorTaMap[u.id]
            };
          });

          res.json(200, { users: result });
        });
      });
    })
    .catch(function(err) {
      console.error('Error in roleCtrl.searchUsers:', err);
      res.json(500, { msg: 'Error searching users' });
    });
};

/**
 * Gets all projects and the role status for a specific user.
 * Route: GET /api/roles/projects?userId=...
 * Only returns projects where the current authenticated user is a TA or Owner.
 */
var getProjectsForRoleManagement = function(req, res) {
  var targetUserId = req.query.userId ? parseInt(req.query.userId, 10) : null;
  var currentUserId = req.user.id;

  return canUserManageAnyRoles(currentUserId)
    .then(function(canManage) {
      if (!canManage) {
        return res.json(403, { msg: 'Forbidden: Only course staff can manage roles.', projects: [] });
      }
      // Retrieve project IDs where the requesting user is a TA or Owner
      return getAuthorizedProjectIdsForUser(currentUserId);
    })
    .then(function(authorizedProjectIds) {
      if (!Array.isArray(authorizedProjectIds)) return; // already sent 403
      if (authorizedProjectIds.length === 0) {
        return res.json(200, { projects: [] });
      }

      // Fetch ONLY projects that currentUserId is authorized to manage
      return db.Project.findAll({
        where: { id: { in: authorizedProjectIds } },
        attributes: ['id', 'projectname', 'language', 'createdAt'],
        include: [
          { model: db.User, as: 'ownerSet', attributes: ['id', 'username'] },
          { model: db.User, as: 'taSet', attributes: ['id', 'username'] }
        ],
        order: 'id DESC'
      })
      .then(function(projects) {
        if (!targetUserId) {
          var mapped = projects.map(function(p) {
            return {
              id: p.id,
              projectname: p.projectname,
              language: p.language,
              createdAt: p.createdAt,
              owners: (p.ownerSet || []).map(function(o) { return o.username; }),
              tas: (p.taSet || []).map(function(t) { return t.username; }),
              role: 'student'
            };
          });
          return res.json(200, { projects: mapped });
        }

        // Check if targetUser is an Instructor TA for any project owners
        return db.InstructorTa.findAll({
          where: { taId: targetUserId }
        })
        .then(function(instructorTas) {
          var instructorIdsMap = {};
          (instructorTas || []).forEach(function(it) {
            instructorIdsMap[it.instructorId] = true;
          });

          var mapped = projects.map(function(p) {
            var ownerList = p.ownerSet || [];
            var isOwner = ownerList.some(function(o) { return o.id === targetUserId; });
            var isDirectTa = (p.taSet || []).some(function(t) { return t.id === targetUserId; });
            var isInstructorTa = ownerList.some(function(o) { return !!instructorIdsMap[o.id]; });

            var role = 'student';
            if (isOwner) {
              role = 'owner';
            } else if (isDirectTa || isInstructorTa) {
              role = 'ta';
            }

            return {
              id: p.id,
              projectname: p.projectname,
              language: p.language,
              createdAt: p.createdAt,
              owners: ownerList.map(function(o) { return o.username; }),
              tas: (p.taSet || []).map(function(t) { return t.username; }),
              role: role,
              isOwner: isOwner,
              isDirectTa: isDirectTa,
              isInstructorTa: isInstructorTa
            };
          });

          res.json(200, { projects: mapped });
        });
      });
    })
    .catch(function(err) {
      console.error('Error in roleCtrl.getProjectsForRoleManagement:', err);
      res.json(500, { msg: 'Error retrieving projects' });
    });
};

/**
 * Assigns or removes TA role on a list of projects.
 * Route: POST /api/roles/assign
 * Payload: { userId: 3, projectIds: [182478, 188626], role: 'ta' | 'student' }
 * Security: Validates that req.user is course staff and a TA or Owner on ALL specified projects.
 */
var assignRole = function(req, res) {
  var targetUserId = req.body.userId ? parseInt(req.body.userId, 10) : null;
  var projectIds = req.body.projectIds;
  var targetRole = req.body.role; // 'ta' or 'student'
  var currentUserId = req.user.id;

  if (!targetUserId || !projectIds || !Array.isArray(projectIds) || projectIds.length === 0) {
    return res.json(400, { msg: 'Invalid parameters' });
  }

  if (targetRole !== 'ta' && targetRole !== 'student') {
    return res.json(400, { msg: 'Role must be ta or student' });
  }

  var cleanProjectIds = projectIds
    .map(function(id) { return parseInt(id, 10); })
    .filter(function(id) { return !isNaN(id) && id > 0; });

  if (cleanProjectIds.length === 0) {
    return res.json(400, { msg: 'Invalid project IDs' });
  }

  // Authorization check: Verify that req.user is course staff and a TA or Owner on EVERY requested project
  return canUserManageAnyRoles(currentUserId)
    .then(function(canManage) {
      if (!canManage) {
        return null;
      }
      return getAuthorizedProjectIdsForUser(currentUserId);
    })
    .then(function(authorizedIds) {
      if (authorizedIds === null) {
        return res.json(403, { msg: 'Forbidden: Only course staff can assign roles.' });
      }
      var authMap = {};
      (authorizedIds || []).forEach(function(id) { authMap[id] = true; });

      var unauthorized = cleanProjectIds.filter(function(id) { return !authMap[id]; });
      if (unauthorized.length > 0) {
        return res.json(403, {
          msg: 'Forbidden: You do not have permission to manage roles on project(s): ' + unauthorized.join(', ') + '. You must be a TA or Owner on the project.'
        });
      }

      var queries = [];

      if (targetRole === 'ta') {
        // Add targetUser to ProjectsTAs for each project
        cleanProjectIds.forEach(function(pId) {
          queries.push(
            db.sequelize.query(
              'INSERT IGNORE INTO `ProjectsTAs` (`UserId`, `ProjectId`, `createdAt`, `updatedAt`) VALUES (?, ?, NOW(), NOW())',
              { replacements: [targetUserId, pId], raw: true }
            )
          );
        });
      } else {
        // Remove targetUser from ProjectsTAs for each project
        cleanProjectIds.forEach(function(pId) {
          queries.push(
            db.sequelize.query(
              'DELETE FROM `ProjectsTAs` WHERE `UserId` = ? AND `ProjectId` = ?',
              { replacements: [targetUserId, pId], raw: true }
            )
          );
        });
      }

      return Promise.all(queries)
        .then(function() {
          res.json(200, {
            success: true,
            message: 'Successfully updated ' + cleanProjectIds.length + ' project(s)',
            role: targetRole,
            count: cleanProjectIds.length
          });
        });
    })
    .catch(function(err) {
      console.error('Error in roleCtrl.assignRole:', err);
      res.json(500, { msg: 'Error updating project roles' });
    });
};

/**
 * Toggles Instructor-level TA auto-assignment (Solution 1).
 * When enabled, all existing and future projects of req.user automatically include this TA.
 * Route: POST /api/roles/instructorta
 * Payload: { taId: 3, enable: true/false }
 * Security: Validates that req.user is course staff who owns projects.
 */
var toggleInstructorTa = function(req, res) {
  var instructorId = req.user.id;
  var taId = req.body.taId ? parseInt(req.body.taId, 10) : null;
  var enable = !!req.body.enable;

  if (!taId) {
    return res.json(400, { msg: 'Invalid taId parameter' });
  }

  return canUserManageAnyRoles(instructorId)
    .then(function(canManage) {
      if (!canManage) {
        return [[{ count: 0 }]];
      }
      // Verify that instructorId is actually an instructor who owns projects
      return db.sequelize.query(
        'SELECT count(*) as count FROM `ProjectsOwners` WHERE `UserId` = ?',
        { replacements: [instructorId], raw: true }
      );
    })
    .then(function(resQuery) {
      var rows = (Array.isArray(resQuery) && Array.isArray(resQuery[0])) ? resQuery[0] : resQuery;
      var count = rows && rows[0] ? rows[0].count : 0;
      if (count === 0) {
        return res.json(403, { msg: 'Only course instructors can set auto-assigned TAs.' });
      }

    if (enable) {
      // Insert into InstructorTas
      return db.InstructorTa.findOrCreate({
        where: { instructorId: instructorId, taId: taId },
        defaults: { instructorId: instructorId, taId: taId }
      })
      .spread(function(record, created) {
        // Also sync all current projects of this instructor into ProjectsTAs
        return db.sequelize.query(
          'INSERT IGNORE INTO `ProjectsTAs` (`UserId`, `ProjectId`, `createdAt`, `updatedAt`) ' +
          'SELECT ?, po.ProjectId, NOW(), NOW() FROM `ProjectsOwners` po WHERE po.UserId = ?',
          { replacements: [taId, instructorId], raw: true }
        );
      })
      .then(function() {
        res.json(200, {
          success: true,
          isInstructorTa: true,
          message: 'User is now auto-assigned as TA for all current and future projects of this instructor.'
        });
      });
    } else {
      // Remove from InstructorTas
      return db.InstructorTa.destroy({
        where: { instructorId: instructorId, taId: taId }
      })
      .then(function() {
        res.json(200, {
          success: true,
          isInstructorTa: false,
          message: 'User is no longer auto-assigned for future projects of this instructor.'
        });
      });
    }
  })
  .catch(function(err) {
    console.error('Error in roleCtrl.toggleInstructorTa:', err);
    res.json(500, { msg: 'Error updating Instructor TA setting' });
  });
};

module.exports = {
  searchUsers: searchUsers,
  getProjectsForRoleManagement: getProjectsForRoleManagement,
  assignRole: assignRole,
  toggleInstructorTa: toggleInstructorTa,
  getAuthorizedProjectIdsForUser: getAuthorizedProjectIdsForUser,
  canUserManageAnyRoles: canUserManageAnyRoles
};

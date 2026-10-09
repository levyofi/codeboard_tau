/**
 * Controller for managing project roles (Owner, TA, Student)
 * and instructor-level TA auto-assignment (Solution 1).
 */

'use strict';

var db = require('../models'),
  Promise = require('bluebird');

/**
 * Searches users by username or email.
 * Route: GET /api/roles/users?q=...
 */
var searchUsers = function(req, res) {
  var query = req.query.q ? req.query.q.trim() : '';

  if (!query || query.length < 2) {
    return res.json(200, { users: [] });
  }

  var currentUserId = req.user.id;
  var likeQuery = '%' + query + '%';

  db.User.findAll({
    where: db.Sequelize.or(
      { username: { like: likeQuery } },
      { email: { like: likeQuery } },
      { emailPublic: { like: likeQuery } }
    ),
    attributes: ['id', 'username', 'email', 'name', 'imageUrl'],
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
        return {
          id: u.id,
          username: u.username,
          email: u.email,
          name: u.name,
          imageUrl: u.imageUrl,
          isInstructorTa: !!instructorTaMap[u.id]
        };
      });

      res.json(200, { users: result });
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
 */
var getProjectsForRoleManagement = function(req, res) {
  var targetUserId = req.query.userId ? parseInt(req.query.userId, 10) : null;
  var currentUserId = req.user.id;

  // Fetch all projects with their owners and TAs
  db.Project.findAll({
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
 */
var assignRole = function(req, res) {
  var targetUserId = req.body.userId ? parseInt(req.body.userId, 10) : null;
  var projectIds = req.body.projectIds;
  var targetRole = req.body.role; // 'ta' or 'student'

  if (!targetUserId || !projectIds || !Array.isArray(projectIds) || projectIds.length === 0) {
    return res.json(400, { msg: 'Invalid parameters' });
  }

  if (targetRole !== 'ta' && targetRole !== 'student') {
    return res.json(400, { msg: 'Role must be ta or student' });
  }

  var queries = [];

  if (targetRole === 'ta') {
    // Add targetUser to ProjectsTAs for each project
    projectIds.forEach(function(pId) {
      queries.push(
        db.sequelize.query(
          'INSERT IGNORE INTO `ProjectsTAs` (`UserId`, `ProjectId`, `createdAt`, `updatedAt`) VALUES (?, ?, NOW(), NOW())',
          null,
          { raw: true },
          [targetUserId, pId]
        )
      );
    });
  } else {
    // Remove targetUser from ProjectsTAs for each project
    projectIds.forEach(function(pId) {
      queries.push(
        db.sequelize.query(
          'DELETE FROM `ProjectsTAs` WHERE `UserId` = ? AND `ProjectId` = ?',
          null,
          { raw: true },
          [targetUserId, pId]
        )
      );
    });
  }

  Promise.all(queries)
    .then(function() {
      res.json(200, {
        success: true,
        message: 'Successfully updated ' + projectIds.length + ' project(s)',
        role: targetRole,
        count: projectIds.length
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
 */
var toggleInstructorTa = function(req, res) {
  var instructorId = req.user.id;
  var taId = req.body.taId ? parseInt(req.body.taId, 10) : null;
  var enable = !!req.body.enable;

  if (!taId) {
    return res.json(400, { msg: 'Invalid taId parameter' });
  }

  if (enable) {
    // Insert into InstructorTas
    db.InstructorTa.findOrCreate({
      where: { instructorId: instructorId, taId: taId },
      defaults: { instructorId: instructorId, taId: taId }
    })
    .spread(function(record, created) {
      // Also sync all current projects of this instructor into ProjectsTAs
      return db.sequelize.query(
        'INSERT IGNORE INTO `ProjectsTAs` (`UserId`, `ProjectId`, `createdAt`, `updatedAt`) ' +
        'SELECT ?, po.ProjectId, NOW(), NOW() FROM `ProjectsOwners` po WHERE po.UserId = ?',
        null,
        { raw: true },
        [taId, instructorId]
      );
    })
    .then(function() {
      res.json(200, {
        success: true,
        isInstructorTa: true,
        message: 'User is now auto-assigned as TA for all current and future projects of this instructor.'
      });
    })
    .catch(function(err) {
      console.error('Error enabling Instructor TA:', err);
      res.json(500, { msg: 'Error enabling Instructor TA' });
    });
  } else {
    // Remove from InstructorTas
    db.InstructorTa.destroy({
      where: { instructorId: instructorId, taId: taId }
    })
    .then(function() {
      res.json(200, {
        success: true,
        isInstructorTa: false,
        message: 'User is no longer auto-assigned for future projects of this instructor.'
      });
    })
    .catch(function(err) {
      console.error('Error disabling Instructor TA:', err);
      res.json(500, { msg: 'Error disabling Instructor TA' });
    });
  }
};

module.exports = {
  searchUsers: searchUsers,
  getProjectsForRoleManagement: getProjectsForRoleManagement,
  assignRole: assignRole,
  toggleInstructorTa: toggleInstructorTa
};

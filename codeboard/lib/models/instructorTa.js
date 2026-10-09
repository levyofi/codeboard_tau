/**
 * Model for associating an instructor with a designated TA.
 * Any project created or owned by the instructor will automatically
 * grant TA permissions to this user (Solution 1).
 */

module.exports = function(sequelize, DataTypes) {
  var InstructorTa = sequelize.define(
    'InstructorTa',
    {
      instructorId: {
        type: DataTypes.INTEGER,
        allowNull: false
      },
      taId: {
        type: DataTypes.INTEGER,
        allowNull: false
      }
    },
    {
      tableName: 'InstructorTas'
    }
  );

  return InstructorTa;
};

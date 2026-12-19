const { execSync } = require('child_process');
const sha = execSync('git rev-parse HEAD').toString();
module.exports = { extra: { sha } };

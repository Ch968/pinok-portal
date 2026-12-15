const express = require('express');
const archiver = require('archiver');
const path = require('path');
const fs = require('fs');
const { requireAuth, requirePasswordChanged } = require('../auth');
const { audit } = require('../audit');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'));

// CEO only: downloads all uploaded documents and receipts as one zip file
router.get('/files', async (req, res) => {
  if (req.user.group_role !== 'ceo') {
    return res.status(403).json({ error: 'Only the CEO can download a file backup' });
  }
  if (!fs.existsSync(DATA_DIR)) {
    return res.status(404).json({ error: 'There are no files to back up yet' });
  }

  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="portal-files-${stamp}.zip"`);

  const zip = archiver('zip', { zlib: { level: 9 } });
  zip.on('error', err => {
    console.error(err);
    res.end();
  });
  zip.pipe(res);
  zip.directory(DATA_DIR, false);

  await audit(null, req.user.id, 'file_backup_downloaded', 'backup', 'files');
  zip.finalize();
});

module.exports = router;
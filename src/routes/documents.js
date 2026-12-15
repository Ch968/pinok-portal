const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { pool } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const {
  isGroupWide, isSecretary, isAccountant, managerBrandIds, monitorBrandIds,
  docCategoriesFor, parseId, DATE_RE
} = require('../adminScope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

// Files are kept in the data folder, outside the public website folder
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'));
const DOC_DIR = path.join(DATA_DIR, 'documents');

const CATEGORIES = ['cac_policy', 'contract', 'staff', 'financial', 'minutes_letter', 'brand', 'other'];
const ALLOWED_EXT = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.jpg', '.jpeg', '.png'];

const upload = multer({
  storage: multer.diskStorage({
    destination: DOC_DIR,
    filename: (req, file, cb) =>
      cb(null, crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase())) {
      return cb(new Error('Only PDF, Word, Excel, or image files are allowed'));
    }
    cb(null, true);
  }
});

// Who may upload which category
async function canUpload(user, category, brandId) {
  if (isGroupWide(user)) return true;
  if (isSecretary(user)) return !['financial', 'staff'].includes(category);
  if (isAccountant(user)) return ['financial', 'contract', 'cac_policy', 'other'].includes(category);
  if (category === 'brand' && brandId) return (await managerBrandIds(user)).includes(brandId);
  return false;
}

// Brands this person can see brand files for
async function brandAccess(user) {
  return new Set([...(await managerBrandIds(user)), ...(await monitorBrandIds(user))]);
}

function canSee(user, doc, brands) {
  if (isGroupWide(user)) return true;
  if (doc.archived) return false;
  if (doc.category === 'brand') return brands.has(doc.brand_id);
  const allowed = docCategoriesFor(user) || [];
  return allowed.includes(doc.category);
}

// Search and list documents the user is allowed to see
router.get('/', async (req, res) => {
  const params = [`%${String(req.query.q || '').trim()}%`];
  let where = '(d.title ILIKE $1 OR d.original_name ILIKE $1)';

  if (CATEGORIES.includes(req.query.category)) {
    params.push(req.query.category);
    where += ` AND d.category = $${params.length}`;
  }
  const brandFilter = parseId(req.query.brand_id);
  if (brandFilter) {
    params.push(brandFilter);
    where += ` AND d.brand_id = $${params.length}`;
  }
  if (DATE_RE.test(req.query.from)) {
    params.push(req.query.from);
    where += ` AND d.uploaded_at >= $${params.length}::date`;
  }
  if (DATE_RE.test(req.query.to)) {
    params.push(req.query.to);
    where += ` AND d.uploaded_at < ($${params.length}::date + INTERVAL '1 day')`;
  }

  const { rows } = await pool.query(
    `SELECT d.id, d.title, d.category, d.brand_id, d.original_name, d.size_bytes, d.archived,
            b.name AS brand_name, to_char(d.uploaded_at, 'YYYY-MM-DD') AS uploaded_on,
            u.full_name AS uploaded_by
     FROM documents d
     LEFT JOIN brands b ON b.id = d.brand_id
     LEFT JOIN users u ON u.id = d.uploaded_by
     WHERE ${where}
     ORDER BY d.uploaded_at DESC LIMIT 500`,
    params
  );

  const brands = await brandAccess(req.user);
  res.json(rows.filter(d => canSee(req.user, d, brands)));
});

router.post('/', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 10 MB' : err.message;
      return res.status(400).json({ error: message });
    }
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload' });

    const discard = () => fs.unlink(req.file.path, () => {});
    const title = String(req.body.title || '').trim();
    const category = req.body.category;
    const brandId = parseId(req.body.brand_id);

    if (!title || !CATEGORIES.includes(category)) {
      discard();
      return res.status(400).json({ error: 'Enter a title and choose a category' });
    }
    if (category === 'brand' && !brandId) {
      discard();
      return res.status(400).json({ error: 'Choose the brand this file belongs to' });
    }
    if (!(await canUpload(req.user, category, brandId))) {
      discard();
      return res.status(403).json({ error: 'You are not allowed to upload this type of document' });
    }

    const { rows } = await pool.query(
      `INSERT INTO documents (title, category, brand_id, original_name, stored_name, mime_type, size_bytes, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, title`,
      [title, category, brandId, req.file.originalname, req.file.filename,
       req.file.mimetype, req.file.size, req.user.id]
    );
    await audit(null, req.user.id, 'document_uploaded', 'document', rows[0].id, { category, brand_id: brandId });
    res.status(201).json(rows[0]);
  });
});

router.get('/:id/download', async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await pool.query('SELECT * FROM documents WHERE id = $1', [id]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  const brands = await brandAccess(req.user);
  if (!canSee(req.user, doc, brands)) {
    return res.status(403).json({ error: 'You do not have access to this document' });
  }

  const filePath = path.join(DOC_DIR, path.basename(doc.stored_name));
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'The file is missing on the server' });

  await audit(null, req.user.id, 'document_downloaded', 'document', doc.id);
  res.download(filePath, doc.original_name);
});

// Documents are archived, never deleted. Only the CEO or GM can archive.
router.post('/:id/archive', async (req, res) => {
  if (!isGroupWide(req.user)) {
    return res.status(403).json({ error: 'Only the CEO or General Manager can archive documents' });
  }
  const id = parseId(req.params.id);
  const { rows } = await pool.query('UPDATE documents SET archived = TRUE WHERE id = $1 RETURNING id', [id]);
  if (!rows[0]) return res.status(404).json({ error: 'Document not found' });

  await audit(null, req.user.id, 'document_archived', 'document', id);
  res.json({ success: true });
});

module.exports = router;
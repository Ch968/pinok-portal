const express = require('express');
const { pool } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requireGroupRole, requirePasswordChanged } = require('../auth');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

// Everyone signed in can see the brand list
router.get('/', async (req, res) => {
  const { rows } = await pool.query('SELECT id, name, slug, active FROM brands ORDER BY name');
  res.json(rows);
});

// Only the CEO and General Manager can add brands
router.post('/', requireGroupRole('ceo', 'general_manager'), async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Brand name is required' });

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const { rows } = await pool.query(
    'INSERT INTO brands (name, slug) VALUES ($1, $2) RETURNING id, name, slug, active',
    [name, slug]
  );
  await audit(null, req.user.id, 'brand_created', 'brand', rows[0].id, { name });
  res.status(201).json(rows[0]);
});

module.exports = router;
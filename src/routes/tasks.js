const express = require('express');
const { pool, withTransaction } = require('../db');
const { audit } = require('../audit');
const { requireAuth, requirePasswordChanged } = require('../auth');
const {
  localDate, canManageBrand, managedBrandIds, parseBrandId
} = require('../scope');

const router = express.Router();
router.use(requireAuth, requirePasswordChanged);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRIORITIES = ['low', 'medium', 'high'];
const STATUSES = ['pending', 'in_progress', 'under_review', 'completed'];

const TASK_SELECT = `
  SELECT t.id, t.brand_id, b.name AS brand_name, t.title, t.description, t.priority,
         to_char(t.due_date, 'YYYY-MM-DD') AS due_date, t.status,
         COALESCE((
           SELECT json_agg(json_build_object('id', u.id, 'name', u.full_name) ORDER BY u.full_name)
           FROM task_assignees ta JOIN users u ON u.id = ta.user_id
           WHERE ta.task_id = t.id
         ), '[]') AS assignees
  FROM tasks t JOIN brands b ON b.id = t.brand_id`;

// Marks a task overdue when its due date has passed and it isn't completed
function addOverdueFlag(rows) {
  const today = localDate();
  return rows.map(r => ({
    ...r,
    overdue: Boolean(r.due_date) && r.due_date < today && r.status !== 'completed'
  }));
}

// Tasks assigned to me
router.get('/mine', async (req, res) => {
  const { rows } = await pool.query(
    `${TASK_SELECT}
     WHERE t.id IN (SELECT task_id FROM task_assignees WHERE user_id = $1)
     ORDER BY (t.status = 'completed'), t.due_date NULLS LAST`,
    [req.user.id]
  );
  res.json(addOverdueFlag(rows));
});

// All tasks for brands I manage (optionally one brand)
router.get('/', async (req, res) => {
  const brandIds = await managedBrandIds(req.user);
  const filter = parseBrandId(req.query.brand_id);
  const ids = filter ? brandIds.filter(id => id === filter) : brandIds;
  if (!ids.length) return res.json([]);

  const { rows } = await pool.query(
    `${TASK_SELECT}
     WHERE t.brand_id = ANY($1::int[])
     ORDER BY t.created_at DESC
     LIMIT 200`,
    [ids]
  );
  res.json(addOverdueFlag(rows));
});

// Create and assign a task (managers only)
router.post('/', async (req, res) => {
  const b = req.body;
  const brandId = parseBrandId(b.brand_id);
  const title = String(b.title || '').trim();
  const priority = b.priority || 'medium';
  const dueDate = DATE_RE.test(b.due_date) ? b.due_date : null;
  const assigneeIds = [...new Set(
    (Array.isArray(b.assignee_ids) ? b.assignee_ids : []).map(Number).filter(Number.isInteger)
  )];

  if (!brandId || !title) return res.status(400).json({ error: 'Brand and title are required' });
  if (!PRIORITIES.includes(priority)) return res.status(400).json({ error: 'Invalid priority' });
  if (!assigneeIds.length) return res.status(400).json({ error: 'Assign the task to at least one person' });
  if (!(await canManageBrand(req.user, brandId))) {
    return res.status(403).json({ error: 'You can only create tasks for brands you manage' });
  }

  // Everyone assigned must belong to this brand
  const { rows: members } = await pool.query(
    'SELECT user_id FROM user_brand_assignments WHERE brand_id = $1 AND user_id = ANY($2::int[])',
    [brandId, assigneeIds]
  );
  if (members.length !== assigneeIds.length) {
    return res.status(400).json({ error: 'Everyone assigned must belong to this brand' });
  }

  const task = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO tasks (brand_id, title, description, priority, due_date, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [brandId, title, b.description || null, priority, dueDate, req.user.id]
    );
    for (const uid of assigneeIds) {
      await client.query('INSERT INTO task_assignees (task_id, user_id) VALUES ($1, $2)', [rows[0].id, uid]);
    }
    await audit(client, req.user.id, 'task_created', 'task', rows[0].id, { brand_id: brandId, assignees: assigneeIds });
    return rows[0];
  });

  res.status(201).json(task);
});

// Update a task's status and add a note
// Staff can move a task to pending, in progress, or under review. Only managers can mark it completed.
router.post('/:id/updates', async (req, res) => {
  const status = req.body.status;
  const note = String(req.body.note || '').trim() || null;
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });

  const { rows } = await pool.query('SELECT id, brand_id, status FROM tasks WHERE id = $1', [req.params.id]);
  const task = rows[0];
  if (!task) return res.status(404).json({ error: 'Task not found' });

  const isManager = await canManageBrand(req.user, task.brand_id);
  const { rowCount: isAssignee } = await pool.query(
    'SELECT 1 FROM task_assignees WHERE task_id = $1 AND user_id = $2',
    [task.id, req.user.id]
  );
  if (!isManager && !isAssignee) return res.status(403).json({ error: 'This task is not assigned to you' });
  if (!isManager && status === 'completed') {
    return res.status(403).json({ error: 'Send the task for review. A manager will mark it completed.' });
  }
  if (status === 'under_review' && !note) {
    return res.status(400).json({ error: 'Add a note on what was completed so the manager can check it' });
  }

  await withTransaction(async (client) => {
    await client.query('UPDATE tasks SET status = $2, updated_at = NOW() WHERE id = $1', [task.id, status]);
    await client.query(
      'INSERT INTO task_updates (task_id, user_id, status, note) VALUES ($1, $2, $3, $4)',
      [task.id, req.user.id, status, note]
    );
    await audit(client, req.user.id, 'task_updated', 'task', task.id, { from: task.status, to: status });
  });

  res.json({ success: true, status });
});

module.exports = router;
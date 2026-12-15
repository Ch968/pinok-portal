require('dotenv').config();
require('express-async-errors');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

const authRoutes = require('./routes/auth');
const staffRoutes = require('./routes/staff');
const brandRoutes = require('./routes/brands');
const attendanceRoutes = require('./routes/attendance');
const reportRoutes = require('./routes/reports');
const taskRoutes = require('./routes/tasks');
const secretaryRoutes = require('./routes/secretary');
const documentRoutes = require('./routes/documents');
const announcementRoutes = require('./routes/announcements');
const leaveRoutes = require('./routes/leave');
const financeRoutes = require('./routes/finance');
const managementRoutes = require('./routes/management');
const twofactorRoutes = require('./routes/twofactor');
const backupRoutes = require('./routes/backup'); 


if (!process.env.JWT_SECRET || !process.env.DATABASE_URL) {
  console.error('Set JWT_SECRET and DATABASE_URL in your .env file first.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/', (req, res) => res.redirect('/login.html'));

app.use('/api/auth', authRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/brands', brandRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/secretary', secretaryRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/leave', leaveRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/management', managementRoutes);
app.use('/api/auth/2fa', twofactorRoutes);
app.use('/api/backup', backupRoutes);

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Shows friendly messages and keeps database details away from users
app.use((err, req, res, next) => {
  if (err.code === '23505') return res.status(409).json({ error: 'This record already exists' });
  if (err.code === '23503') return res.status(400).json({ error: 'One of the selected items does not exist' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Portal running on http://localhost:${PORT}`);
});
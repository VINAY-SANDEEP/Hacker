
require('dotenv').config();

const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const streamifier = require('streamifier');
const cors = require('cors');

const app = express();

// ---------- Config ----------
const PORT = process.env.PORT || 4000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://user1:qwertyuiop@cluster0.mhqjitr.mongodb.net/place?retryWrites=true&w=majority&appName=Cluster0';
const CLOUDINARY_FOLDER = process.env.CLOUDINARY_FOLDER || 'placements';
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

// ---------- Cloudinary Initialization ----------
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

if (!cloudinary.config().cloud_name || !cloudinary.config().api_key || !cloudinary.config().api_secret) {
  console.warn('Warning: Cloudinary credentials are not fully set. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in .env');
}

// ---------- Multer (memory storage) ----------
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype || !file.mimetype.startsWith('image/')) {
      const err = new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'Only image files are allowed');
      return cb(err, false);
    }
    cb(null, true);
  }
});

// ---------- Mongoose Model ----------
const placementSchema = new mongoose.Schema({
  companyName: { type: String, required: true },
  packageLPA: { type: String, default: null },
  role: { type: String, default: null },
  description: { type: String, default: null },
  shortlisted: { type: [String], default: [] },
  imageUrl: { type: String, default: null },
  imagePublicId: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
});

const Placement = mongoose.model('Placement', placementSchema);

// ---------- Middleware ----------
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ---------- Helpers ----------
function parseShortlist(input) {
  if (!input) return [];
  return String(input)
    .replace(/\r/g, '\n')
    .split(/[\n,]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * Upload a buffer to Cloudinary and return the result object.
 * @param {Buffer} buffer
 * @param {string} filenameBase
 * @param {string} folder
 * @returns {Promise<Object>}
 */
function uploadBufferToCloudinary(buffer, filenameBase, folder = CLOUDINARY_FOLDER) {
  return new Promise((resolve, reject) => {
    const opts = {
      folder,
      resource_type: 'image',
      // public_id intentionally left to Cloudinary unless filenameBase provided
    };
    if (filenameBase) {
      // remove extension if any
      opts.public_id = String(filenameBase).replace(/\.[^/.]+$/, '').slice(0, 200);
    }

    const uploadStream = cloudinary.uploader.upload_stream(opts, (error, result) => {
      if (error) return reject(error);
      resolve(result);
    });

    streamifier.createReadStream(buffer).pipe(uploadStream);
  });
}

// ---------- Routes ----------

app.get('/', (req, res) => {
  res.json({ ok: true, message: 'Placement API (Cloudinary-backed) running' });
});

/**
 * POST /api/placements
 * form-data fields:
 *  - companyName (required)
 *  - packageLPA
 *  - role
 *  - description
 *  - shortlisted (comma/newline separated)
 *  - companyLogo (file)  <-- optional file field name
 */
app.post('/api/placements', upload.single('companyLogo'), async (req, res) => {
  try {
    const { companyName = '', packageLPA = '', role = '', description = '', shortlisted = '' } = req.body;

    if (!companyName || String(companyName).trim().length === 0) {
      return res.status(400).json({ error: 'companyName is required' });
    }

    let imageUrl = null;
    let imagePublicId = null;

    if (req.file) {
      try {
        const safeName = (companyName || 'company').toString().replace(/[^\w\-]/g, '-').slice(0, 50);
        const filename = `${Date.now()}-${safeName}`;

        const result = await uploadBufferToCloudinary(req.file.buffer, filename);
        imageUrl = result.secure_url || result.url || null;
        imagePublicId = result.public_id || null;
      } catch (cloudErr) {
        console.error('Cloudinary upload error:', cloudErr);
        // Multer already validated file size/type; respond with 400 or 500 depending on cause
        return res.status(500).json({ error: 'Failed to upload image to Cloudinary', detail: cloudErr.message || cloudErr.toString() });
      }
    }

    const placement = new Placement({
      companyName: String(companyName).trim(),
      packageLPA: packageLPA ? String(packageLPA).trim() : null,
      role: role ? String(role).trim() : null,
      description: description ? String(description).trim() : null,
      shortlisted: parseShortlist(shortlisted),
      imageUrl,
      imagePublicId,
    });

    const saved = await placement.save();
    return res.status(201).json({ message: 'Placement saved', placement: saved });
  } catch (err) {
    console.error('POST /api/placements error:', err);
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: `File size should be <= ${MAX_FILE_SIZE} bytes` });
      }
      return res.status(400).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET list (most recent first)
app.get('/api/placements', async (req, res) => {
  try {
    const items = await Placement.find().sort({ createdAt: -1 }).limit(500).exec();
    res.json({ placements: items });
  } catch (err) {
    console.error('GET /api/placements error:', err);
    res.status(500).json({ error: 'Failed to fetch placements' });
  }
});

// GET single
app.get('/api/placements/:id', async (req, res) => {
  try {
    const item = await Placement.findById(req.params.id).exec();
    if (!item) return res.status(404).json({ error: 'Placement not found' });
    res.json({ placement: item });
  } catch (err) {
    console.error('GET /api/placements/:id error:', err);
    res.status(500).json({ error: 'Failed to fetch placement' });
  }
});

// DELETE placement and Cloudinary image
app.delete('/api/placements/:id', async (req, res) => {
  try {
    const item = await Placement.findByIdAndDelete(req.params.id).exec();
    if (!item) return res.status(404).json({ error: 'Placement not found' });

    if (item.imagePublicId) {
      try {
        await cloudinary.uploader.destroy(item.imagePublicId, { resource_type: 'image' });
      } catch (destroyErr) {
        console.warn('Failed to delete image from Cloudinary:', destroyErr);
        // We don't fail the request because DB doc is already deleted
      }
    }

    res.json({ message: 'Placement deleted' });
  } catch (err) {
    console.error('DELETE /api/placements/:id error:', err);
    res.status(500).json({ error: 'Failed to delete placement' });
  }
});

// ---------- Start (connect to MongoDB then listen) ----------
async function start() {
  try {
    // Use modern connection call (no legacy options)
    await mongoose.connect(MONGO_URI);
    console.log('Connected to MongoDB');

    app.listen(PORT, () => {
      console.log(`Server listening on port ${PORT}`);
      console.log('Cloudinary folder:', CLOUDINARY_FOLDER);
    });
  } catch (err) {
    console.error('Failed to connect to MongoDB:', err);
    process.exit(1);
  }
}

start();

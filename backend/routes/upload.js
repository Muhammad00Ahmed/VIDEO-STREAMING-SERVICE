const express = require('express');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const AWS = require('aws-sdk');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const router = express.Router();

// Configure AWS S3
const s3 = new AWS.S3({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION
});

// Configure multer for video upload
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/temp/');
  },
  filename: (req, file, cb) => {
    cb(null, `${uuidv4()}${path.extname(file.originalname)}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 * 1024 }, // 5GB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = /mp4|avi|mov|mkv|webm/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    
    if (extname && mimetype) {
      return cb(null, true);
    }
    cb(new Error('Only video files are allowed'));
  }
});

// Upload video endpoint
router.post('/upload', upload.single('video'), async (req, res) => {
  try {
    const { title, description, category } = req.body;
    const videoFile = req.file;
    
    if (!videoFile) {
      return res.status(400).json({ error: 'No video file provided' });
    }
    
    // Generate unique video ID
    const videoId = uuidv4();
    
    // Get video metadata
    const metadata = await getVideoMetadata(videoFile.path);
    
    // Start transcoding job
    const transcodingJob = await startTranscoding(videoFile.path, videoId);
    
    // Save video info to database
    const video = await Video.create({
      videoId,
      title,
      description,
      category,
      originalFilename: videoFile.originalname,
      duration: metadata.duration,
      resolution: metadata.resolution,
      size: videoFile.size,
      status: 'processing',
      uploadedBy: req.user.id
    });
    
    res.status(202).json({
      success: true,
      message: 'Video upload started',
      videoId,
      status: 'processing'
    });
    
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Failed to upload video' });
  }
});

// Get video metadata
function getVideoMetadata(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      
      const videoStream = metadata.streams.find(s => s.codec_type === 'video');
      
      resolve({
        duration: metadata.format.duration,
        resolution: `${videoStream.width}x${videoStream.height}`,
        bitrate: metadata.format.bit_rate,
        codec: videoStream.codec_name
      });
    });
  });
}

// Start transcoding process
async function startTranscoding(inputPath, videoId) {
  const resolutions = [
    { name: '1080p', width: 1920, height: 1080, bitrate: '5000k' },
    { name: '720p', width: 1280, height: 720, bitrate: '2800k' },
    { name: '480p', width: 854, height: 480, bitrate: '1400k' },
    { name: '360p', width: 640, height: 360, bitrate: '800k' }
  ];
  
  const outputDir = `uploads/processed/${videoId}`;
  fs.mkdirSync(outputDir, { recursive: true });
  
  // Transcode to multiple resolutions
  const transcodingPromises = resolutions.map(res => {
    return transcodeVideo(inputPath, outputDir, videoId, res);
  });
  
  // Generate thumbnail
  const thumbnailPromise = generateThumbnail(inputPath, outputDir, videoId);
  
  // Generate HLS playlist
  const hlsPromise = generateHLS(inputPath, outputDir, videoId);
  
  await Promise.all([...transcodingPromises, thumbnailPromise, hlsPromise]);
  
  // Upload to S3
  await uploadToS3(outputDir, videoId);
  
  // Clean up local files
  fs.rmSync(inputPath);
  fs.rmSync(outputDir, { recursive: true });
  
  return { videoId, status: 'completed' };
}

// Transcode video to specific resolution
function transcodeVideo(inputPath, outputDir, videoId, resolution) {
  return new Promise((resolve, reject) => {
    const outputPath = path.join(outputDir, `${resolution.name}.mp4`);
    
    ffmpeg(inputPath)
      .size(`${resolution.width}x${resolution.height}`)
      .videoBitrate(resolution.bitrate)
      .audioCodec('aac')
      .audioBitrate('128k')
      .format('mp4')
      .on('end', () => resolve(outputPath))
      .on('error', reject)
      .save(outputPath);
  });
}

// Generate thumbnail
function generateThumbnail(inputPath, outputDir, videoId) {
  return new Promise((resolve, reject) => {
    const outputPath = path.join(outputDir, 'thumbnail.jpg');
    
    ffmpeg(inputPath)
      .screenshots({
        timestamps: ['10%'],
        filename: 'thumbnail.jpg',
        folder: outputDir,
        size: '1280x720'
      })
      .on('end', () => resolve(outputPath))
      .on('error', reject);
  });
}

// Generate HLS playlist
function generateHLS(inputPath, outputDir, videoId) {
  return new Promise((resolve, reject) => {
    const playlistPath = path.join(outputDir, 'playlist.m3u8');
    
    ffmpeg(inputPath)
      .outputOptions([
        '-codec: copy',
        '-start_number 0',
        '-hls_time 10',
        '-hls_list_size 0',
        '-f hls'
      ])
      .output(playlistPath)
      .on('end', () => resolve(playlistPath))
      .on('error', reject)
      .run();
  });
}

// Upload processed files to S3
async function uploadToS3(directory, videoId) {
  const files = fs.readdirSync(directory);
  
  const uploadPromises = files.map(file => {
    const filePath = path.join(directory, file);
    const fileContent = fs.readFileSync(filePath);
    
    const params = {
      Bucket: process.env.AWS_S3_BUCKET,
      Key: `videos/${videoId}/${file}`,
      Body: fileContent,
      ContentType: getContentType(file)
    };
    
    return s3.upload(params).promise();
  });
  
  await Promise.all(uploadPromises);
}

function getContentType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const types = {
    '.mp4': 'video/mp4',
    '.m3u8': 'application/x-mpegURL',
    '.ts': 'video/MP2T',
    '.jpg': 'image/jpeg'
  };
  return types[ext] || 'application/octet-stream';
}

module.exports = router;
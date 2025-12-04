const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { 
  initDatabase, 
  getLatestSensorData, 
  getSensorHistory, 
  getDevices,
  getAllDevicesLatestData,
  saveServoCommand 
} = require('./database');
const MqttHandler = require('./mqtt-handler');

const app = express();
const PORT = process.env.PORT || 3000;


// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Initialize MQTT - PENTING: Global instance
const mqttHandler = new MqttHandler();

// Middleware untuk development - allow semua
app.use((req, res, next) => {
  // Set CORS headers
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  
  // Handle preflight
  if (req.method === 'OPTIONS') {
    return res.status(200).json({});
  }
  
  next();
});

// Atau pakai cors package dengan wildcard
app.use(cors({
  origin: '*',
  credentials: false, // Set false jika pakai wildcard
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Initialize application
async function initializeApp() {
  try {
    console.log('🚀 Initializing IoT Backend...');
    
    // Initialize database
    await initDatabase();
    
    // Initialize MQTT
    mqttHandler.connect();
    
    console.log('✅ IoT Backend initialized successfully');
  } catch (error) {
    console.error('❌ Failed to initialize app:', error);
  }
}

// Initialize app when server starts
initializeApp();

// ==================== API ROUTES ====================

// Health check dengan MQTT status
app.get('/', (req, res) => {
  const mqttStatus = mqttHandler ? mqttHandler.getStatus() : { isConnected: false };
  
  res.json({
    message: '🚀 IoT Backend on LOCAL Server is Running!',
    status: 'active',
    environment: process.env.NODE_ENV || 'development',
    port: PORT,
    timestamp: new Date().toISOString(),
    mqtt: mqttStatus,
    endpoints: {
      devices: '/api/devices',
      data: '/api/data',
      history: '/api/history/:deviceId',
      device_status: '/api/device-status/:deviceId',
      dashboard: '/api/dashboard',
      control: {
        servo: '/api/control/servo',
        water: '/api/control/water'
      },
      mqtt: '/api/mqtt-status'
    }
  });
});

// Get all devices
app.get('/api/devices', async (req, res) => {
  try {
    const devices = await getDevices();
    res.json({
      devices: devices,
      count: devices.length,
      status: 'success'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get latest sensor data - UPDATE DENGAN FORMAT BARU
app.get('/api/data', async (req, res) => {
  try {
    const deviceId = req.query.device_id;
    let data;
    
    if (deviceId) {
      data = await getLatestSensorData(deviceId);
    } else {
      data = await getAllDevicesLatestData();
    }
    
    // Format response untuk frontend - SAMA SEPERTI DI index.js
    const formattedData = Array.isArray(data) 
      ? data.map(item => formatSensorData(item))
      : formatSensorData(data);
    
    res.json({
      data: formattedData,
      status: 'success',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get sensor history - UPDATE DENGAN FORMAT BARU
app.get('/api/history/:deviceId', async (req, res) => {
  try {
    const { deviceId } = req.params;
    const limit = parseInt(req.query.limit) || 50;
    
    const history = await getSensorHistory(deviceId, limit);
    
    // Format history data - SAMA SEPERTI DI index.js
    const formattedHistory = history.map(item => formatSensorData(item));
    
    res.json({
      device_id: deviceId,
      history: formattedHistory,
      count: history.length,
      status: 'success'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get device status - ENDPOINT BARU
app.get('/api/device-status/:deviceId', async (req, res) => {
  try {
    const { deviceId } = req.params;
    
    const latestData = await getLatestSensorData(deviceId);
    
    if (!latestData) {
      return res.status(404).json({ 
        error: 'Device not found or no data available',
        device_id: deviceId
      });
    }
    
    const status = {
      device_id: latestData.device_id,
      online: true, // Asumsi device online jika ada data terbaru
      last_seen: latestData.timestamp,
      sensor_data: formatSensorData(latestData),
      servo_status: getServoStatus(latestData.servo_angle),
      weather_prediction: {
        prediction: latestData.ai_prediction,
        confidence: latestData.ai_confidence,
        raining: latestData.raining
      }
    };
    
    res.json({
      status: 'success',
      device: status
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get dashboard - ENDPOINT BARU
app.get('/api/dashboard', async (req, res) => {
  try {
    const [devices, latestData] = await Promise.all([
      getDevices(),
      getAllDevicesLatestData()
    ]);
    
    const dashboardData = {
      summary: {
        total_devices: devices.length,
        online_devices: devices.filter(d => d.is_online).length,
        devices_with_rain: latestData.filter(d => d.raining).length,
        last_updated: new Date().toISOString()
      },
      devices: latestData.map(device => ({
        device_id: device.device_id,
        temperature: device.temperature,
        humidity: device.humidity,
        pressure: device.pressure,
        servo_angle: device.servo_angle,
        servo_status: getServoStatus(device.servo_angle),
        raining: device.raining,
        ai_prediction: device.ai_prediction,
        ai_confidence: device.ai_confidence,
        last_update: device.timestamp,
        is_online: true // Asumsi online jika ada data terbaru
      }))
    };
    
    res.json({
      status: 'success',
      dashboard: dashboardData
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Control servo
app.post('/api/control/servo', async (req, res) => {
  try {
    const { device_id, angle, command_by } = req.body;
    
    if (!device_id || angle === undefined) {
      return res.status(400).json({ error: 'Device ID and angle are required' });
    }
    
    const validatedAngle = Math.max(0, Math.min(180, parseInt(angle)));
    
    // Save command to database
    await saveServoCommand({
      device_id,
      target_angle: validatedAngle,
      final_angle: validatedAngle,
      command_by: command_by || 'web_api',
      status: 'sent'
    });
    
    // Publish to MQTT
    mqttHandler.publishServoCommand(device_id, validatedAngle, command_by || 'web_api');
    
    res.json({
      status: 'success',
      message: `Servo command sent to ${device_id}: ${validatedAngle}°`,
      device_id: device_id,
      angle: validatedAngle
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Control water
app.post('/api/control/water', (req, res) => {
  try {
    const { device_id, state, command_by } = req.body;
    
    if (!device_id || state === undefined) {
      return res.status(400).json({ error: 'Device ID and state are required' });
    }
    
    mqttHandler.publishWaterCommand(device_id, state, command_by || 'web_api');
    
    res.json({
      status: 'success',
      message: `Water command sent to ${device_id}: ${state}`,
      device_id: device_id,
      water_state: state
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// MQTT Status endpoint
app.get('/api/mqtt-status', (req, res) => {
  const status = mqttHandler ? mqttHandler.getStatus() : { isConnected: false };
  res.json({ 
    mqtt: status,
    server: 'local',
    timestamp: new Date().toISOString()
  });
});

// ==================== HELPER FUNCTIONS ====================

// Format sensor data untuk frontend - SAMA SEPERTI DI index.js
function formatSensorData(data) {
  if (!data) return null;
  
  return {
    // Basic device info
    device_id: data.device_id,
    
    // Sensor readings
    temperature: data.temperature,
    humidity: data.humidity,
    pressure: data.pressure,
    
    // Servo information
    servo_angle: data.servo_angle,
    servo_state: data.servo_state,
    servo_status: getServoStatus(data.servo_angle), // "BUKA" atau "TUTUP"
    
    // Water/rain information
    water_state: data.water_state,
    raining: data.raining,
    
    // AI predictions
    ai_prediction: data.ai_prediction,
    ai_confidence: data.ai_confidence,
    
    // Timestamps
    timestamp: data.timestamp,
    created_at: data.created_at,
    
    // Additional calculated fields
    status: getOverallStatus(data),
    last_update: data.timestamp
  };
}

// Helper function untuk menentukan status servo
function getServoStatus(servoAngle) {
  if (servoAngle === undefined || servoAngle === null) return 'UNKNOWN';
  return servoAngle >= 90 ? 'TUTUP' : 'BUKA';
}

// Helper function untuk menentukan overall status
function getOverallStatus(data) {
  if (data.raining) return 'HUJAN';
  if (data.ai_prediction === 'Hujan' && data.ai_confidence > 0.7) return 'AKAN_HUJAN';
  return 'CERAH';
}

// ==================== ENDPOINT TAMBAHAN (UNTUK DEVELOPMENT) ====================

// Test MQTT connection endpoint
app.get('/api/test-mqtt', (req, res) => {
  const status = mqttHandler.getStatus();
  
  res.json({
    mqtt_status: status,
    test: {
      message: "MQTT connection test",
      timestamp: new Date().toISOString()
    }
  });
});

// Manual publish endpoint
app.post('/api/mqtt/publish', (req, res) => {
  const { topic, message } = req.body;
  
  if (!topic || !message) {
    return res.status(400).json({ error: 'Topic and message are required' });
  }
  
  mqttHandler.mqttClient.publish(topic, JSON.stringify(message), (err) => {
    if (err) {
      res.status(500).json({ error: err.message });
    } else {
      res.json({ 
        status: 'published', 
        topic, 
        message 
      });
    }
  });
});

// Handle 404
app.use('*', (req, res) => {
  res.status(404).json({ 
    error: 'Endpoint not found',
    available_endpoints: [
      'GET  /',
      'GET  /api/devices', 
      'GET  /api/data',
      'GET  /api/history/:deviceId',
      'GET  /api/device-status/:deviceId',
      'GET  /api/dashboard',
      'POST /api/control/servo',
      'POST /api/control/water',
      'GET  /api/mqtt-status',
      'GET  /api/test-mqtt'
    ]
  });
});

// Error handler
app.use((error, req, res, next) => {
  console.error('❌ Server error:', error);
  res.status(500).json({ 
    error: 'Internal server error',
    message: error.message 
  });
});

// ==================== SERVER STARTUP ====================

async function startServer() {
  try {
    console.log('🚀 Starting IoT Local Server...');
    console.log('📦 Initializing database...');
    
    // Initialize database (sudah dilakukan di initializeApp, tapi double check)
    await initDatabase();
    
    console.log('📡 Initializing MQTT connection...');
    // Start MQTT handler - PENTING: Sebelum server listen
    mqttHandler.connect();
    
    // Start HTTP server
    app.listen(PORT, () => {
      console.log('\n✅ ===== SERVER STARTED SUCCESSFULLY =====');
      console.log(`🌐 Server URL: http://localhost:${PORT}`);
      console.log(`⚙️  Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`📊 Database: Supabase`);
      console.log(`📡 MQTT Broker: ${process.env.MQTT_BROKER}`);
      console.log(`🕒 Started at: ${new Date().toLocaleString()}`);
      console.log('=========================================\n');
      
      console.log('🎯 Available Endpoints:');
      console.log(`   http://localhost:${PORT}/`);
      console.log(`   http://localhost:${PORT}/api/devices`);
      console.log(`   http://localhost:${PORT}/api/data`);
      console.log(`   http://localhost:${PORT}/api/dashboard`);
      console.log(`   http://localhost:${PORT}/api/device-status/raspi001`);
      console.log(`   http://localhost:${PORT}/api/mqtt-status`);
    });
    
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGINT', () => {
  console.log('\n🛑 Shutting down server gracefully...');
  if (mqttHandler && mqttHandler.mqttClient) {
    mqttHandler.mqttClient.end();
  }
  process.exit(0);
});

// Start the server
startServer();
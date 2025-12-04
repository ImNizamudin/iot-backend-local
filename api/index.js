const express = require('express');
const cors = require('cors');
const { 
  initDatabase, 
  getLatestSensorData, 
  getSensorHistory, 
  getDevices,
  getAllDevicesLatestData,
  saveServoCommand 
} = require('../database');
const MqttHandler = require('../mqtt-handler');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Global instances
const mqttHandler = new MqttHandler();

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

// Initialize app when module loads
initializeApp();

// ==================== API ROUTES ====================

// Health check
app.get('/', (req, res) => {
  const mqttStatus = mqttHandler ? mqttHandler.getStatus() : { isConnected: false };
  
  res.json({
    message: '🚀 IoT Backend Server is Running!',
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

// Get latest sensor data
app.get('/api/data', async (req, res) => {
  try {
    const deviceId = req.query.device_id;
    let data;
    
    if (deviceId) {
      data = await getLatestSensorData(deviceId);
    } else {
      data = await getAllDevicesLatestData();
    }
    
    // Format response untuk frontend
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

// Get sensor history
app.get('/api/history/:deviceId', async (req, res) => {
  try {
    const { deviceId } = req.params;
    const limit = parseInt(req.query.limit) || 50;
    
    const history = await getSensorHistory(deviceId, limit);
    
    // Format history data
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

// Get device status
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
      online: true,
      last_seen: latestData.timestamp,
      sensor_data: formatSensorData(latestData),
      servo_status: getServoStatus(latestData.servo_angle),
      weather_prediction: {
        prediction: latestData.ai_prediction,    // "AKAN HUJAN (65%)"
        estimation: latestData.ai_confidence,    // "> 6 Jam"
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

// Get dashboard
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
        ai_prediction: device.ai_prediction,    // "AKAN HUJAN (65%)"
        ai_estimation: device.ai_confidence,    // "> 6 Jam"
        last_update: device.timestamp,
        is_online: true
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

    console.log(`Received servo control command: device_id=${device_id}, angle=${angle}, command_by=${command_by}`);
    
    // Validate angle
    const validatedAngle = Math.max(0, Math.min(180, parseInt(angle)));
    
    // Save command to database
    await saveServoCommand({
      device_id,
      target_angle: validatedAngle,
      final_angle: validatedAngle,
      command_by: command_by || 'web_api',
      status: 'sent'
    });
    
    // PUBLISH COMMAND KE RASPI
    if (mqttHandler) {
      mqttHandler.publishServoCommand(device_id, validatedAngle, command_by || 'web_api');
    }
    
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
    
    // PUBLISH COMMAND KE RASPI
    if (mqttHandler) {
      mqttHandler.publishWaterCommand(device_id, state, command_by || 'web_api');
    }
    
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

// Get MQTT status
app.get('/api/mqtt-status', (req, res) => {
  const status = mqttHandler ? mqttHandler.getStatus() : { isConnected: false };
  res.json({ 
    mqtt: status,
    server: 'online',
    timestamp: new Date().toISOString()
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
      'GET  /api/mqtt-status'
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

// ==================== HELPER FUNCTIONS ====================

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
    servo_status: getServoStatus(data.servo_angle),
    
    // Water/rain information
    water_state: data.water_state,
    raining: data.raining,
    
    // AI predictions - FORMAT BARU
    ai_prediction: data.ai_prediction,      // "AKAN HUJAN (65%)"
    ai_estimation: data.ai_confidence,      // "> 6 Jam"
    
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

// Helper function untuk menentukan overall status - DIPERBARUI
function getOverallStatus(data) {
  if (data.raining) return 'HUJAN';
  
  // Extract confidence dari ai_prediction string
  const prediction = data.ai_prediction || '';
  if (prediction.includes('AKAN HUJAN')) {
    return 'AKAN_HUJAN';
  }
  if (prediction.includes('HUJAN (SAAT INI)')) {
    return 'HUJAN';
  }
  
  return 'CERAH';
}

// Export untuk Vercel
module.exports = app;
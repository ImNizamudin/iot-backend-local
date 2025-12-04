const mqtt = require('mqtt');
const { saveSensorData, saveServoCommand } = require('./database');

class MqttHandler {
  constructor() {
    this.mqttClient = null;
    this.host = process.env.MQTT_BROKER || 'mqtt://broker.hivemq.com';
    this.port = process.env.MQTT_PORT || 1883;
    this.isConnected = false;
  }

  connect() {
    if (this.isConnected) {
      console.log('ℹ️ MQTT already connected');
      return;
    }

    console.log(`🔗 Connecting to MQTT: ${this.host}:${this.port}`);
    
    this.mqttClient = mqtt.connect(this.host, { 
      port: this.port,
      reconnectPeriod: 5000,
      connectTimeout: 10000
    });

    this.mqttClient.on('error', (err) => {
      console.log('❌ MQTT error:', err.message);
      this.isConnected = false;
    });

    this.mqttClient.on('connect', () => {
      this.isConnected = true;
      console.log('✅ MQTT connected to broker:', this.host);
      
      this.mqttClient.subscribe('sensor/raspi001/data', (err) => {
        if (!err) console.log('📡 Subscribed to sensor/raspi001/data');
      });
    });

    this.mqttClient.on('disconnect', () => {
      this.isConnected = false;
      console.log('🔄 MQTT disconnected');
    });

    this.mqttClient.on('offline', () => {
      this.isConnected = false;
      console.log('🔴 MQTT offline');
    });

    // Handle incoming messages dengan error handling lebih baik
    this.mqttClient.on('message', async (topic, message) => {
      console.log(`📨 MQTT received on ${topic}`);
      
      try {
        // Validasi message tidak kosong
        if (!message || message.length === 0) {
          console.log('⚠️ Empty message received, skipping');
          return;
        }
        
        const messageStr = message.toString();
        
        // Validasi JSON format
        if (!this.isValidJSON(messageStr)) {
          console.log('❌ Invalid JSON format, skipping:', messageStr.substring(0, 100));
          return;
        }
        
        const data = JSON.parse(messageStr);
        
        if (topic === 'sensor/raspi001/data') {
          await this.handleSensorData(data);
        }
        
      } catch (error) {
        console.error('❌ Error processing MQTT message:', error.message);
      }
    });
  }

  // Helper function untuk validasi JSON
  isValidJSON(str) {
    try {
      JSON.parse(str);
      return true;
    } catch (e) {
      return false;
    }
  }

  async handleSensorData(data) {
    try {
      // Validasi data required fields
      if (!data.device_id) {
        console.log('❌ Missing device_id in sensor data');
        return;
      }

      console.log('📊 Raw MQTT Data Received:', {
        device_id: data.device_id,
        temperature: data.temperature,
        humidity: data.humidity,
        pressure: data.pressure,
        raining: data.raining,
        ai_prediction: data.ai_prediction,
        ai_confidence: data.ai_confidence
      });

      // Data sudah dalam format yang benar dari Raspberry Pi
      const sensorData = {
        device_id: data.device_id,
        temperature: data.temperature || 0,
        humidity: data.humidity || 0,
        pressure: data.pressure || 0,
        servo_state: data.servo_state || 0,
        servo_angle: data.servo_angle || 0,
        water_state: data.water_state || false,
        raining: data.raining || false,
        ai_prediction: data.ai_prediction || '',  // "AKAN HUJAN (65%)"
        ai_confidence: data.ai_confidence || ''   // "> 6 Jam" - SEKARANG STRING
      };
      
      console.log('💾 Processing sensor data:', sensorData.device_id);
      await saveSensorData(sensorData);
      
    } catch (error) {
      console.error('❌ Error saving sensor data:', error.message);
    }
  }

  // Publish servo control command
  publishServoCommand(deviceId, angle, commandBy = 'web_user') {
    if (!this.isConnected) {
      console.error('❌ MQTT not connected, cannot publish');
      return;
    }
    
    const topic = `control/${deviceId}/servo`;
    const command = {
      device_id: deviceId,
      angle: parseInt(angle),
      command_by: commandBy,
      timestamp: new Date().toISOString()
    };
    
    this.mqttClient.publish(topic, JSON.stringify(command));
    console.log(`🎯 Servo command published: ${deviceId} -> ${angle}°`);
  }

  // Publish water control command
  publishWaterCommand(deviceId, state, commandBy = 'web_user') {
    if (!this.isConnected) {
      console.error('❌ MQTT not connected, cannot publish');
      return;
    }
    
    const topic = `control/${deviceId}/water`;
    const command = {
      device_id: deviceId,
      state: Boolean(state),
      command_by: commandBy,
      timestamp: new Date().toISOString()
    };
    
    this.mqttClient.publish(topic, JSON.stringify(command));
    console.log(`💧 Water command published: ${deviceId} -> ${state}`);
  }

  // Check connection status
  getStatus() {
    return {
      isConnected: this.isConnected,
      broker: this.host,
      port: this.port
    };
  }
}

module.exports = MqttHandler;
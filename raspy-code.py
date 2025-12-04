import time
import datetime
import board
import busio
import adafruit_dht
from adafruit_bme280 import basic as adafruit_bme280
import RPi.GPIO as GPIO
import joblib
import numpy as np
import os
from collections import deque
import threading
import paho.mqtt.client as mqtt
import json

# ==========================================
#           KONFIGURASI
# ==========================================

INTERVAL_DETIK = 2

# Warna Terminal
C_RESET  = "\033[0m"
C_RED    = "\033[91m"
C_GREEN  = "\033[92m"
C_YELLOW = "\033[93m"
C_CYAN   = "\033[96m"
C_BOLD   = "\033[1m"
C_WHITE  = "\033[97m"

# Pin Configuration
PIN_HUJAN   = 18
PIN_DHT     = board.D27
PIN_SERVO_1 = 12
PIN_SERVO_2 = 13

# MQTT Configuration
MQTT_BROKER = "broker.hivemq.com"
MQTT_PORT = 1883
DEVICE_ID = "raspi001"

# Topics
TOPIC_SENSOR = f"sensor/{DEVICE_ID}/data"
TOPIC_SERVO = f"control/{DEVICE_ID}/servo"
TOPIC_WATER = f"control/{DEVICE_ID}/water"

# Servo Configuration
TARGET_OPEN = 0
TARGET_CLOSE = 180

# ==========================================
#           INISIALISASI
# ==========================================

# --- SETUP GPIO ---
GPIO.setmode(GPIO.BCM)
GPIO.setwarnings(False)

# 1. Sensor Hujan
GPIO.setup(PIN_HUJAN, GPIO.IN, pull_up_down=GPIO.PUD_UP)

# 2. Servo
GPIO.setup(PIN_SERVO_1, GPIO.OUT)
GPIO.setup(PIN_SERVO_2, GPIO.OUT)

# Inisialisasi PWM (50Hz adalah standar servo)
pwm_servo1 = GPIO.PWM(PIN_SERVO_1, 50)
pwm_servo2 = GPIO.PWM(PIN_SERVO_2, 50)

# Mulai PWM dengan Duty Cycle 0 (Diam)
pwm_servo1.start(0)
pwm_servo2.start(0)

# Variabel untuk kontrol servo
servo_lock = threading.Lock()
current_angle = 0  # 0 = Buka, 180 = Tutup (Ini referensi Servo 1)

# 3. Sensor DHT22
dht_sensor = None
try:
    dht_sensor = adafruit_dht.DHT22(PIN_DHT)
    print(f"{C_GREEN}✅ DHT22 Sensor Initialized{C_RESET}")
except Exception as e:
    print(f"{C_RED}❌ DHT22 Error: {e}{C_RESET}")

# 4. Sensor BME280
sensor_tekanan = None
try:
    i2c = busio.I2C(board.SCL, board.SDA)
    try:
        sensor_tekanan = adafruit_bme280.Adafruit_BME280_I2C(i2c, address=0x76)
    except:
        sensor_tekanan = adafruit_bme280.Adafruit_BME280_I2C(i2c, address=0x77)

    if sensor_tekanan:
        sensor_tekanan.sea_level_pressure = 1013.25
        print(f"{C_GREEN}✅ BME280 Sensor Initialized{C_RESET}")
except Exception as e:
    print(f"{C_RED}❌ BME280 Error: {e}{C_RESET}")

# 5. Load AI Model
model_ai = None
try:
    model_package = joblib.load('model_info.joblib')
    model_ai = model_package['model']
    print(f"{C_GREEN}✅ AI Model Loaded Successfully{C_RESET}")
except Exception as e:
    print(f"{C_YELLOW}⚠️  AI Model not found: {e}{C_RESET}")

# 6. MQTT Client
mqtt_client = None
mqtt_connected = False

# 7. Data Buffer untuk AI
DATA_BUFFER = deque(maxlen=5)

# ==========================================
#           FUNGSI SERVO (MODIFIED)
# ==========================================

def angle_to_duty_cycle(angle):
    """Konversi sudut (0-180) ke duty cycle (2-12)"""
    return 2 + (angle / 18)

def set_servo_smooth(pwm, target_angle, start_angle, duration=2.0):
    """
    Gerakkan servo secara smooth dengan interpolasi.
    Menerima parameter 'start_angle' agar bisa menghandle
    posisi start yang berbeda untuk servo 2 (mirroring).
    """
    steps = int(duration * 50)  # 50 steps per second
    step_delay = duration / steps

    # Hitung selisih dari start_angle yang spesifik
    angle_diff = target_angle - start_angle

    for i in range(steps + 1):
        # Interpolasi linear
        intermediate_angle = start_angle + (angle_diff * i / steps)
        duty = angle_to_duty_cycle(intermediate_angle)

        # Aktifkan sinyal PWM
        pwm.ChangeDutyCycle(duty)
        time.sleep(step_delay)

    # Pastikan mencapai target akhir
    final_duty = angle_to_duty_cycle(target_angle)
    pwm.ChangeDutyCycle(final_duty)
    time.sleep(0.1)

    # Matikan sinyal untuk mencegah getaran
    pwm.ChangeDutyCycle(0)

def move_servo_simultaneous(target_pos):
    """Gerakkan kedua servo secara berlawanan (Mirroring)"""
    global current_angle

    with servo_lock:
        # Tentukan target sudut sistem (berdasarkan Servo 1)
        # BUKA = 0 derajat, TUTUP = 180 derajat
        target_angle_system = TARGET_CLOSE if target_pos == 'T' else TARGET_OPEN

        # Jika sudah di posisi yang diinginkan, tidak perlu bergerak
        if current_angle == target_angle_system:
            return True

        try:
            # Update status sedang bergerak
            global status_kanopi_terakhir
            status_kanopi_terakhir = "SEDANG_BERGERAK"

            # Durasi gerakan (detik)
            movement_duration = 2.0

            # --- LOGIKA BERLAWANAN ---
            # Servo 1: Bergerak Normal (Start: Current, Target: System Target)
            s1_start = current_angle
            s1_target = target_angle_system

            # Servo 2: Bergerak Terbalik (Start: 180-Current, Target: 180-System Target)
            # Contoh: Jika sistem mau ke 180 (Tutup), Servo 2 malah ke 0.
            s2_start = 180 - current_angle
            s2_target = 180 - target_angle_system

            # Thread untuk servo 1 (Normal)
            def move_servo1():
                set_servo_smooth(pwm_servo1, s1_target, s1_start, movement_duration)

            # Thread untuk servo 2 (Inverted / Berlawanan)
            def move_servo2():
                set_servo_smooth(pwm_servo2, s2_target, s2_start, movement_duration)

            # Jalankan kedua servo secara paralel
            thread1 = threading.Thread(target=move_servo1)
            thread2 = threading.Thread(target=move_servo2)

            thread1.start()
            thread2.start()

            # Tunggu kedua servo selesai
            thread1.join()
            thread2.join()

            # Update posisi terkini (Simpan posisi Servo 1 sebagai referensi sistem)
            current_angle = target_angle_system
            status_kanopi_terakhir = "TUTUP" if target_pos == 'T' else "BUKA"

            print(f"{C_GREEN}✅ Servo Moved: S1->{s1_target}°, S2->{s2_target}° ({status_kanopi_terakhir}){C_RESET}")
            return True

        except Exception as e:
            print(f"{C_RED}❌ Error moving servo: {e}{C_RESET}")
            return False

def kontrol_servo_langsung(posisi):
    """Fungsi wrapper untuk kontrol servo yang smooth"""
    return move_servo_simultaneous(posisi)

# ==========================================
#           FUNGSI MQTT & SENSOR
# ==========================================

def on_mqtt_connect(client, userdata, flags, rc):
    global mqtt_connected
    if rc == 0:
        mqtt_connected = True
        print(f"{C_GREEN}✅ MQTT Connected to {MQTT_BROKER}{C_RESET}")
        client.subscribe(TOPIC_SERVO)
        client.subscribe(TOPIC_WATER)
        print(f"{C_GREEN}📡 Subscribed to control topics{C_RESET}")
    else:
        print(f"{C_RED}❌ MQTT Connection failed with code {rc}{C_RESET}")

def on_mqtt_message(client, userdata, msg):
    """Handle incoming commands dari Web/Server"""
    try:
        payload = msg.payload.decode()
        data = json.loads(payload)
        print(f"{C_CYAN}📨 MQTT Received on {msg.topic}: {payload}{C_RESET}")

        if msg.topic == TOPIC_SERVO:
            angle = data.get('angle', 90)
            print(f"{C_YELLOW}🎯 Servo Command Received: {angle}°{C_RESET}")
            if angle >= 90:
                target_pos = 'T'
            else:
                target_pos = 'B'
            kontrol_servo_langsung(target_pos)

        elif msg.topic == TOPIC_WATER:
            state = data.get('state', False)
            status = "ON" if state else "OFF"
            print(f"{C_YELLOW}💧 Water Command Received: {status}{C_RESET}")

    except Exception as e:
        print(f"{C_RED}❌ Error processing MQTT command: {e}{C_RESET}")

def connect_mqtt():
    global mqtt_client, mqtt_connected
    try:
        mqtt_client = mqtt.Client()
        mqtt_client.on_connect = on_mqtt_connect
        mqtt_client.on_message = on_mqtt_message
        mqtt_client.connect(MQTT_BROKER, MQTT_PORT, 60)
        mqtt_client.loop_start()
        return True
    except Exception as e:
        print(f"{C_RED}❌ MQTT Connection error: {e}{C_RESET}")
        return False

def publish_sensor_data(temp, hum, press, is_raining, servo_angle, ai_prediction, ai_confidence, servo_state_int):
    if not mqtt_connected:
        return
    try:
        sensor_data = {
            "device_id": DEVICE_ID,
            "temperature": round(temp, 1) if temp is not None else 0,
            "humidity": round(hum, 1) if hum is not None else 0,
            "pressure": round(press, 1) if press is not None else 0,
            "servo_angle": servo_angle,
            "servo_state": servo_state_int,
            "water_state": False,
            "raining": is_raining if is_raining is not None else False,
            "ai_prediction": ai_prediction,
            "ai_confidence": ai_confidence,
            "timestamp": datetime.datetime.now().isoformat()
        }
        mqtt_client.publish(TOPIC_SENSOR, json.dumps(sensor_data))
        print(f"{C_GREEN}📤 MQTT Published: {sensor_data['temperature']}°C, {sensor_data['pressure']}hPa, AI: {ai_prediction}{C_RESET}")
    except Exception as e:
        print(f"{C_RED}❌ MQTT Publish error: {e}{C_RESET}")

def baca_sensor():
    h, t, p, raining = None, None, None, None
    if dht_sensor:
        try:
            t = dht_sensor.temperature
            h = dht_sensor.humidity
        except RuntimeError: pass
        except Exception as e: print(f"{C_RED}❌ DHT Error: {e}{C_RESET}")

    if sensor_tekanan:
        try: p = sensor_tekanan.pressure
        except Exception as e: print(f"{C_RED}❌ BME Error: {e}{C_RESET}")

    try:
        val = GPIO.input(PIN_HUJAN)
        raining = (val == 0)
    except Exception as e: print(f"{C_RED}❌ Rain Sensor Error: {e}{C_RESET}")

    return h, p, t, raining

def prediksi_cuaca(buffer, is_raining):
    if is_raining == True:
        return "HUJAN (SAAT INI)", "SEKARANG"

    if len(buffer) < 2:
        return "Analisis...", "-"

    curr, prev = buffer[-1], buffer[-2]
    delta_press = curr[1] - prev[1]
    label = "CERAH"
    estimasi = "-"

    if model_ai:
        try:
            ft = np.array([[curr[0], curr[1], curr[2], delta_press, curr[0]-prev[0]]])
            pred = model_ai.predict(ft)[0]
            label = "AKAN HUJAN" if pred == 1 else "CERAH"
        except:
            if delta_press < -0.5 and curr[0] > 75: label = "AKAN HUJAN"
    else:
        if delta_press < -0.5 and curr[0] > 75: label = "AKAN HUJAN"

    if label == "AKAN HUJAN":
        if delta_press < -1.0:    estimasi = "< 1 Jam"
        elif delta_press < -0.5: estimasi = "1 - 3 Jam"
        elif delta_press < -0.2: estimasi = "3 - 6 Jam"
        else:                    estimasi = "> 6 Jam"
    return label, estimasi

# ==========================================
#           FUNGSI UTAMA (DASHBOARD)
# ==========================================

def clear_screen():
    os.system('cls' if os.name == 'nt' else 'clear')

def tampilkan_dashboard(waktu, temp, hum, press, status_hujan, prediksi_ai, confidence, estimasi_waktu, aksi_kanopi, hitung_mundur, total_waktu):
    clear_screen()
    print(f"{C_CYAN}========================================{C_RESET}")
    print(f"{C_BOLD}    SISTEM PROTEKSI TANAMAN OTOMATIS    {C_RESET}")
    print(f"{C_CYAN}========================================{C_RESET}")
    print(f" Waktu Update : {waktu}")

    mqtt_status = f"{C_GREEN}TERHUBUNG{C_RESET}" if mqtt_connected else f"{C_RED}TERPUTUS{C_RESET}"
    print(f" Status MQTT  : {mqtt_status}")

    t_str = f"{temp:.1f}°C" if temp is not None else "Error"
    h_str = f"{hum:.1f}%" if hum is not None else "Error"
    p_str = f"{press:.1f} hPa" if press is not None else "Error" # <--- INI YG DITAMBAHKAN

    print(f"{C_CYAN}----------------------------------------{C_RESET}")
    print(f" {C_YELLOW}DATA SENSOR{C_RESET}")
    print(f"Suhu         : {t_str}")
    print(f"Kelembaban   : {h_str}")
    print(f"Tekanan      : {p_str}") # <--- INI JUGA DITAMBAHKAN

    if status_hujan == "BASAH":
        print(f"Sensor Hujan : {C_RED}{C_BOLD}HUJAN (BASAH){C_RESET}")
    else:
        print(f"Sensor Hujan : {C_GREEN}KERING{C_RESET}")

    print(f"{C_CYAN}----------------------------------------{C_RESET}")
    print(f" {C_YELLOW}PREDIKSI AI{C_RESET}")
    print(f"Prediksi     : {prediksi_ai}")
    print(f"Estimasi     : {estimasi_waktu}")

    print(f"{C_CYAN}========================================{C_RESET}")
    if aksi_kanopi == "TUTUP":
        print(f"KANOPI       : {C_RED}{C_BOLD}TERTUTUP (S1:180 / S2:0){C_RESET}")
    elif aksi_kanopi == "BUKA":
        print(f"KANOPI       : {C_GREEN}{C_BOLD}TERBUKA (S1:0 / S2:180){C_RESET}")
    else:
        print(f"KANOPI       : {C_YELLOW}{aksi_kanopi}{C_RESET}")

    max_bar_length = 20
    ratio = hitung_mundur / total_waktu
    fill_len = int(ratio * max_bar_length)
    bar = "█" * fill_len + "░" * (max_bar_length - fill_len)
    print(f" {C_WHITE}Update: {C_BOLD}{hitung_mundur}s {C_RESET} {C_CYAN}[{bar}]{C_RESET}")

# ==========================================
#           PROGRAM UTAMA
# ==========================================

try:
    status_kanopi_terakhir = "UNKNOWN"

    print(f"{C_CYAN}========================================{C_RESET}")
    print(f"{C_BOLD}    STARTING IOT PLANT PROTECTION SYSTEM    {C_RESET}")
    print(f"{C_CYAN}========================================{C_RESET}")

    connect_mqtt()
    time.sleep(2)

    # Inisialisasi Awal: Buka dengan smooth
    print(f"{C_YELLOW}🎯 Initializing: Opening canopy...{C_RESET}")
    kontrol_servo_langsung('B')
    time.sleep(1)

    print(f"{C_GREEN}✅ System Ready! Starting main loop...{C_RESET}")
    time.sleep(1)

    while True:
        hum, press, temp, is_raining = baca_sensor()
        timestamp = datetime.datetime.now().strftime("%H:%M:%S")

        target_aksi = "BUKA"
        pred_label = "Menunggu"
        estimasi = "-"
        hujan_status_str = "ERROR"
        conf = 0.0

        if hum is not None and press is not None and temp is not None:
            DATA_BUFFER.append((hum, press, temp))

        if is_raining is None: hujan_status_str = "ERROR"
        elif is_raining: hujan_status_str = "BASAH"
        else: hujan_status_str = "KERING"

        # --- LOGIKA KONTROL ---
        if is_raining == True:
            target_aksi = "TUTUP"
            pred_label = "HUJAN (SAAT INI)"
            estimasi = "SEKARANG"
        elif hum is not None and press is not None and temp is not None:
            pred_label, estimasi = prediksi_cuaca(DATA_BUFFER, is_raining)
            if model_ai:
                try:
                    curr, prev = DATA_BUFFER[-1], DATA_BUFFER[-2]
                    ft = np.array([[curr[0], curr[1], curr[2], curr[1]-prev[1], curr[0]-prev[0]]])
                    conf = model_ai.predict_proba(ft)[0][1]
                except: conf = 0.5

            if pred_label == "AKAN HUJAN" and conf > 0.65:
                target_aksi = "TUTUP"
            else:
                target_aksi = "BUKA"
        else:
            target_aksi = "BUKA"
            pred_label = "Sensor Error"

        # MQTT Prediction String
        if pred_label == "AKAN HUJAN": ai_prediction_mqtt = f"AKAN HUJAN ({conf*100:.0f}%)"
        elif pred_label == "CERAH": ai_prediction_mqtt = f"CERAH ({conf*100:.0f}%)"
        else: ai_prediction_mqtt = pred_label

        servo_angle = TARGET_CLOSE if target_aksi == "TUTUP" else TARGET_OPEN
        servo_state_int = 180 if target_aksi == "TUTUP" else 0

        publish_sensor_data(temp, hum, press, is_raining, servo_angle, ai_prediction_mqtt, estimasi, servo_state_int)

        # Eksekusi Servo
        if target_aksi != status_kanopi_terakhir and status_kanopi_terakhir != "SEDANG_BERGERAK":
            kode = 'T' if target_aksi == "TUTUP" else 'B'
            servo_thread = threading.Thread(target=kontrol_servo_langsung, args=(kode,))
            servo_thread.daemon = True
            servo_thread.start()

        # Update Dashboard
        for sisa_waktu in range(INTERVAL_DETIK, 0, -1):
            tampilkan_dashboard(timestamp, temp, hum, press, hujan_status_str, pred_label, conf, estimasi, status_kanopi_terakhir, sisa_waktu, INTERVAL_DETIK)
            time.sleep(1)

except KeyboardInterrupt:
    print(f"\n{C_YELLOW}🛑 Menghentikan sistem...{C_RESET}")
    if mqtt_client:
        mqtt_client.loop_stop()
        mqtt_client.disconnect()

    pwm_servo1.ChangeDutyCycle(0)
    pwm_servo2.ChangeDutyCycle(0)
    time.sleep(0.5)
    pwm_servo1.stop()
    pwm_servo2.stop()
    GPIO.cleanup()
    if dht_sensor: dht_sensor.exit()
    print(f"{C_GREEN}✅ Sistem Berhenti dengan Aman.{C_RESET}")

except Exception as e:
    print(f"{C_RED}❌ Unexpected Error: {e}{C_RESET}")
    GPIO.cleanup()
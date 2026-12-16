// ESP32 -> Wi-Fi -> MK-Net v2 WSS Binary (Method B N-server failover + replay buffer).
// OLED uses a separate I2C controller (SDA21/SCL22); LSM6DSV16X uses Wire (SDA32/SCL33).
#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <Preferences.h>
#include <WebSocketsClient.h>
#include <esp_timer.h>
#include <esp_system.h>
#include <sys/time.h>
#include <math.h>
#include "config.h"
#include "trust-roots.h"
#include "sensor-config.h"
#include "mknet_proto.h"
#include "oled.h"

#ifndef MK_WS_ENTRY_URL
#error MK_WS_ENTRY_URL missing; run node --env-file=.env scripts/prepare-firmware.mjs
#endif
#ifndef MK_STATION_NUMERIC_ID
#define MK_STATION_NUMERIC_ID 0x4D4B0001u
#endif

constexpr int MK_SDA=32,MK_SCL=33,RATE=120,SAMPLE_QUEUE_DEPTH=1200;
constexpr uint32_t REPLAY_SLOTS=128u,REPLAY_MASK=REPLAY_SLOTS-1u;
constexpr int MAX_ENDPOINTS=6;

// LSM6DSV16X register map (ST DS13439 / AN5763)
constexpr uint8_t REG_FIFO_CTRL3=0x09,REG_FIFO_CTRL4=0x0A,REG_WHO_AM_I=0x0F;
constexpr uint8_t REG_CTRL1=0x10,REG_CTRL3=0x12,REG_CTRL8=0x17;
constexpr uint8_t REG_FIFO_STATUS1=0x1B,REG_FIFO_STATUS2=0x1C;
constexpr uint8_t REG_TIMESTAMP0=0x40,REG_INTERNAL_FREQ=0x4F,REG_FUNCTIONS_ENABLE=0x50;
constexpr uint8_t REG_FIFO_DATA_OUT_TAG=0x78;
constexpr uint8_t LSM6DSV16X_WHO_AM_I_VAL=0x70;
constexpr float   LSM_SENSITIVITY_UG_PER_LSB=61.0f; // +/-2g full scale = 0.061 mg/LSB = 61 ug/LSB

struct SampleItem {
  uint32_t espTsUs;
  uint16_t statusFlags;
  int32_t  accelUg[3];
};

struct ReplaySlot {
  uint32_t seqNo;
  uint16_t len;
  uint8_t  data[MKNET_HDR_SIZE];
};

uint8_t sensorAddress=0;
QueueHandle_t sampleQueue=nullptr;
volatile uint32_t discarded=0,sensorGaps=0;

void fail(const char *message){Serial.println(message);while(true)delay(1000);}

void enqueueSample(const SampleItem &item){
  if(xQueueSend(sampleQueue,&item,0)!=pdTRUE){
    SampleItem dropped;
    if(xQueueReceive(sampleQueue,&dropped,0)==pdTRUE)discarded++;
    if(xQueueSend(sampleQueue,&item,0)!=pdTRUE)discarded++;
  }
}

bool writeRegister(uint8_t reg,uint8_t val){
  Wire.beginTransmission(sensorAddress);Wire.write(reg);Wire.write(val);
  return Wire.endTransmission()==0;
}

bool readRegisters(uint8_t reg,uint8_t *data,size_t length){
  Wire.beginTransmission(sensorAddress);Wire.write(reg);
  if(Wire.endTransmission(false)!=0)return false;
  if(Wire.requestFrom(sensorAddress,(uint8_t)length)!=(int)length)return false;
  for(size_t i=0;i<length;i++)data[i]=Wire.read();
  return true;
}

uint32_t little32(const uint8_t *p){
  return uint32_t(p[0])|(uint32_t(p[1])<<8)|(uint32_t(p[2])<<16)|(uint32_t(p[3])<<24);
}

bool initLsm6dsv16x(uint8_t addr){
  sensorAddress=addr;
  uint8_t who=0;
  if(!readRegisters(REG_WHO_AM_I,&who,1)||who!=LSM6DSV16X_WHO_AM_I_VAL)return false;
  // Soft reset and wait for boot
  if(!writeRegister(REG_CTRL3,0x01))return false;
  delay(20);
  // BDU=1, IF_INC=1
  if(!writeRegister(REG_CTRL3,0x44))return false;
  // +/-2g full scale (FS_XL=00)
  if(!writeRegister(REG_CTRL8,0x00))return false;
  // High-performance 120 Hz ODR (ODR_XL=0110)
  if(!writeRegister(REG_CTRL1,0x06))return false;
  // Enable hardware timestamp counter (TIMESTAMP_EN=bit6)
  if(!writeRegister(REG_FUNCTIONS_ENABLE,0x40))return false;
  // FIFO accel batching 120 Hz (BDR_XL=0110)
  if(!writeRegister(REG_FIFO_CTRL3,0x06))return false;
  // Bypass first to clear FIFO, then Continuous/Stream mode with timestamp decimation=1 (0x46)
  if(!writeRegister(REG_FIFO_CTRL4,0x40))return false;
  if(!writeRegister(REG_FIFO_CTRL4,0x46))return false;
  return true;
}

void lsmSampleTask(void*){
  bool previous=false;
  double lastUs=0,nextUs=0;
  float prevUg[3]={0,0,0};
  bool haveTimestamp=false,havePending=false;
  uint8_t timestampSlot=0,pendingSlot=0;
  uint32_t timestamp=0;
  float pendingUg[3]={0,0,0};
  uint8_t fineRaw=0;
  if(!readRegisters(REG_INTERNAL_FREQ,&fineRaw,1))fail("Sensor clock trim read failed");
  // ST AN5763 sections 6.4 / 9.11: factory trim and a timestamp in each FIFO slot.
  const double tickUs=1e6/(46080.0*(1.0+0.0013*(int8_t)fineRaw));
  const double samplePeriod=tickUs*384.0;

  auto resetFifo=[&](){
    previous=false;haveTimestamp=false;havePending=false;
    writeRegister(REG_FIFO_CTRL4,0x40);
    writeRegister(REG_FIFO_CTRL4,0x46);
  };

  auto add=[&](const float *valuesUg,double us){
    if(previous&&(us<=lastUs||fabs((us-lastUs)-samplePeriod)>3000.0)){previous=false;sensorGaps++;}
    if(!previous){
      nextUs=us;lastUs=us;
      for(int a=0;a<3;a++)prevUg[a]=valuesUg[a];
    }
    while(nextUs<=us){
      const double alpha=(us==lastUs)?1.0:(nextUs-lastUs)/(us-lastUs);
      SampleItem item;
      item.espTsUs=(uint32_t)(int64_t)nextUs;
      item.statusFlags=0x0001u;
      for(int a=0;a<3;a++){
        const double v=prevUg[a]+alpha*(valuesUg[a]-prevUg[a]);
        item.accelUg[a]=(int32_t)llround(v);
      }
      enqueueSample(item);
      nextUs+=1e6/RATE;
    }
    for(int a=0;a<3;a++)prevUg[a]=valuesUg[a];
    lastUs=us;previous=true;
  };

  while(true){
    uint8_t st[2];
    if(!readRegisters(REG_FIFO_STATUS1,st,2)){sensorGaps++;resetFifo();vTaskDelay(pdMS_TO_TICKS(4));continue;}
    const uint16_t level=uint16_t(st[0])|(uint16_t(st[1]&0x01u)<<8);
    const bool ovr=(st[1]&0x40u)!=0;
    if(ovr){sensorGaps++;resetFifo();vTaskDelay(pdMS_TO_TICKS(4));continue;}
    if(!level){vTaskDelay(pdMS_TO_TICKS(4));continue;}

    uint8_t clockBytes[4];
    const int64_t before=esp_timer_get_time();
    if(!readRegisters(REG_TIMESTAMP0,clockBytes,4)){sensorGaps++;resetFifo();continue;}
    const int64_t after=esp_timer_get_time();
    if(after-before>2000){vTaskDelay(1);continue;}
    const double currentUs=(before+after)/2.0;
    const uint32_t currentTicks=little32(clockBytes);

    for(unsigned i=0;i<level;i++){
      uint8_t entry[7];
      if(!readRegisters(REG_FIFO_DATA_OUT_TAG,entry,7)){sensorGaps++;resetFifo();break;}
      const uint8_t tag=entry[0]>>3,slot=(entry[0]>>1)&3;
      if(tag==4){
        timestamp=little32(entry+1);timestampSlot=slot;haveTimestamp=true;
        if(havePending&&pendingSlot==slot){
          add(pendingUg,currentUs-(int32_t)(currentTicks-timestamp)*tickUs);
          havePending=false;
        }
      }else if(tag==2){
        float valuesUg[3];
        for(int a=0;a<3;a++){
          const int16_t raw=(int16_t)(uint16_t(entry[1+a*2])|(uint16_t(entry[2+a*2])<<8));
          valuesUg[a]=raw*LSM_SENSITIVITY_UG_PER_LSB;
        }
        if(haveTimestamp&&timestampSlot==slot){
          add(valuesUg,currentUs-(int32_t)(currentTicks-timestamp)*tickUs);
        }else{
          if(havePending){sensorGaps++;previous=false;}
          for(int a=0;a<3;a++)pendingUg[a]=valuesUg[a];
          pendingSlot=slot;havePending=true;
        }
      }
    }
    vTaskDelay(1);
  }
}

#include "adxl335.h"

// ---- MK-Net v2 Method B WebSocket Binary transport (Core 0) ----
static Preferences      g_prefs;
static WebSocketsClient g_ws;
static String           g_endpoints[MAX_ENDPOINTS];
static int              g_endpointCount=0;
static int              g_epIdx=0;
static String           g_savedBlob="";
static String           g_extraHeaders;

static ReplaySlot g_replay[REPLAY_SLOTS];
static uint32_t   g_seqNo=0,g_ackedSeqNo=0,g_sentCount=0,g_replayCount=0;
static uint16_t   g_sessionId=1;
static volatile bool g_wsConnected=false;
static volatile bool g_needReplay=false;
static uint32_t   g_discSinceMs=0;
static volatile uint32_t g_lastAckMs=0;

static void parseEndpoints(const String &blob,bool persist){
  String tmp[MAX_ENDPOINTS];
  int count=0,start=0;
  while(start<(int)blob.length()&&count<MAX_ENDPOINTS){
    int nl=blob.indexOf('\n',start);
    if(nl<0)nl=blob.length();
    String u=blob.substring(start,nl);
    u.trim();
    if(u.startsWith("ws://")||u.startsWith("wss://")){
      bool dup=false;
      for(int k=0;k<count;k++)if(tmp[k]==u)dup=true;
      if(!dup)tmp[count++]=u;
    }
    start=nl+1;
  }
  bool hasEntry=false;
  for(int i=0;i<count;i++)if(tmp[i]==MK_WS_ENTRY_URL)hasEntry=true;
  if(!hasEntry&&count<MAX_ENDPOINTS)tmp[count++]=MK_WS_ENTRY_URL;

  if(count>0){
    for(int i=0;i<count;i++)g_endpoints[i]=tmp[i];
    g_endpointCount=count;
    if(persist&&blob!=g_savedBlob){
      g_savedBlob=blob;
      g_prefs.putString("urls",g_savedBlob);
      Serial.printf("[MK-Net v2] Persisted %d healthy server URLs to NVS\n",count);
    }
  }
}

static void connectCurrentEndpoint(){
  if(g_endpointCount<=0)return;
  if(g_epIdx>=g_endpointCount)g_epIdx=0;
  String url=g_endpoints[g_epIdx];
  const bool useSSL=url.startsWith("wss://");
  String rest=url.substring(useSSL?6:5);
  int slash=rest.indexOf('/');
  String hostPort=(slash>=0)?rest.substring(0,slash):rest;
  String path=(slash>=0)?rest.substring(slash):"/v1/mknet";
  path+=(path.indexOf('?')>=0?"&":"?");
  path+=String("station=")+MK_STATION_ID+"&sensor="+selectedSensorName();
  int colon=hostPort.indexOf(':');
  String host=(colon>=0)?hostPort.substring(0,colon):hostPort;
  uint16_t port=(colon>=0)?(uint16_t)hostPort.substring(colon+1).toInt():(useSSL?443:80);

  Serial.printf("[MK-Net v2] Connecting [%d/%d] %s\n",g_epIdx+1,g_endpointCount,url.c_str());
  g_ws.disconnect();
  g_ws.setExtraHeaders(g_extraHeaders.c_str());
  if(useSSL){
    g_ws.beginSslWithCA(host.c_str(),port,path.c_str(),MK_ROOT_CA,"");
  }else{
    g_ws.begin(host.c_str(),port,path.c_str(),"");
  }
  g_ws.setReconnectInterval(2000);
  // App-level MKNET_MSG_ACK (every 100 ms) + server-side 15s ping already keep the link alive;
  // avoid Links2004 enableHeartbeat() false-timeout disconnects under bursty TLS writes.
  g_discSinceMs=millis();
}

static void onWsEvent(WStype_t type,uint8_t *payload,size_t length){
  switch(type){
    case WStype_CONNECTED:
      g_wsConnected=true;
      g_needReplay=true;
      g_lastAckMs=millis();
      profileMismatch=false;
      Serial.printf("[MK-Net v2] Connected (RSSI %d dBm, acked_seq=%u)\n",WiFi.RSSI(),(unsigned)g_ackedSeqNo);
      break;
    case WStype_DISCONNECTED:
      if(g_wsConnected)Serial.println("[MK-Net v2] Disconnected; will replay unacked samples on reconnect");
      g_wsConnected=false;
      break;
    case WStype_BIN:
      if(length>=4&&payload[0]==MKNET_MAGIC&&((payload[1]>>4)==MKNET_VERSION)){
        const uint8_t mtype=payload[1]&0x0Fu;
        if(mtype==MKNET_MSG_CLUSTER_LIST){
          const uint16_t blen=mknet_get_be16(payload+2);
          if((size_t)blen+4u==length){
            String listStr((const char*)(payload+4),blen);
            parseEndpoints(listStr,true);
          }
        }else if(mtype==MKNET_MSG_ACK||mtype==MKNET_MSG_TIME_SYNC_RESP){
          mknet_ack_t ack;
          mknet_shindo_t shindo;
          bool hasShindo=false;
          if(mknet_decode_ack_with_shindo(payload,length,&ack,&shindo,&hasShindo)){
            g_lastAckMs=millis();
            if((int32_t)(ack.acked_seq_no-g_ackedSeqNo)>0)g_ackedSeqNo=ack.acked_seq_no;
            if(ack.server_utc_us>1700000000000000LL){
              timeval nowTv;gettimeofday(&nowTv,nullptr);
              int64_t localUs=(int64_t)nowTv.tv_sec*1000000LL+nowTv.tv_usec;
              if(llabs(ack.server_utc_us-localUs)>5000000LL){
                timeval tv;tv.tv_sec=ack.server_utc_us/1000000LL;tv.tv_usec=ack.server_utc_us%1000000LL;
                settimeofday(&tv,nullptr);
              }
            }
            if(hasShindo)acceptBinaryDisplayReading(shindo);
          }
        }
      }
      break;
    default:
      break;
  }
}

void uploadTask(void*){
  WiFi.mode(WIFI_STA);WiFi.setSleep(false);WiFi.setAutoReconnect(true);
  configTime(0,0,"time.cloudflare.com","time.google.com","pool.ntp.org");

  g_extraHeaders=String("Authorization: Bearer ")+MK_STATION_TOKEN+"\r\nX-MKNet-Station: "+MK_STATION_ID+"\r\nX-MKNet-Sensor: "+selectedSensorName();

  g_prefs.begin("mknet_ha",false);
  g_savedBlob=g_prefs.getString("urls","");
  g_endpoints[0]=MK_WS_ENTRY_URL;
  g_endpointCount=1;
  if(g_savedBlob.length()>0){
    parseEndpoints(g_savedBlob,false);
    Serial.printf("[MK-Net v2] Restored %d server URLs from NVS\n",g_endpointCount);
  }

  g_sessionId=(uint16_t)(esp_random()&0xFFFFu);
  if(g_sessionId==0)g_sessionId=1;

  g_ws.onEvent(onWsEvent);

  uint32_t lastWifiAttempt=0,lastLog=0;
  bool wsStarted=false;

  while(true){
    if(WiFi.status()!=WL_CONNECTED){
      if(wsStarted){g_ws.disconnect();wsStarted=false;g_wsConnected=false;}
      if(millis()-lastWifiAttempt>10000||lastWifiAttempt==0){
        lastWifiAttempt=millis();
        WiFi.disconnect();
        WiFi.begin(MK_WIFI_SSID,MK_WIFI_PASSWORD);
        Serial.println("Wi-Fi connecting (2.4 GHz)");
      }
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    if(!wsStarted){
      WiFi.setSleep(false);
      connectCurrentEndpoint();
      wsStarted=true;
    }

    g_ws.loop();

    if(!g_wsConnected){
      const uint32_t rotateMs=(g_endpointCount>1)?10000u:30000u;
      if(millis()-g_discSinceMs>rotateMs){
        g_epIdx=(g_epIdx+1)%g_endpointCount;
        connectCurrentEndpoint();
      }
    }else{
      g_discSinceMs=millis();
      // App-level ACK watchdog: recover cleanly only if server stops ACKing for 20s
      if(g_seqNo>g_ackedSeqNo&&uint32_t(millis()-g_lastAckMs)>20000u){
        Serial.println("[MK-Net v2] ACK watchdog timeout (20s); reconnecting cleanly");
        g_wsConnected=false;
        connectCurrentEndpoint();
      }
    }

    // Coalesce 12 frames (384 B = 100 ms) normally, or up to 24 frames (768 B) during catch-up
    static uint8_t txCoalesce[24*MKNET_HDR_SIZE];

    // Replay unacked frames right after reconnect/failover (in 24-frame chunks)
    if(g_wsConnected&&g_needReplay){
      g_needReplay=false;
      if(g_seqNo>g_ackedSeqNo){
        uint32_t startSeq=g_ackedSeqNo+1u;
        if(g_seqNo>REPLAY_SLOTS&&startSeq<g_seqNo-REPLAY_SLOTS+1u){
          startSeq=g_seqNo-REPLAY_SLOTS+1u;
        }
        size_t chunkLen=0;
        for(uint32_t s=startSeq;s<=g_seqNo;s++){
          ReplaySlot &rs=g_replay[s&REPLAY_MASK];
          if(rs.seqNo==s&&rs.len==MKNET_HDR_SIZE){
            rs.data[2]|=MKNET_FLAG_REPLAY;
            memcpy(txCoalesce+chunkLen,rs.data,MKNET_HDR_SIZE);
            chunkLen+=MKNET_HDR_SIZE;
            g_replayCount++;
            if(chunkLen>=sizeof(txCoalesce)){
              g_ws.sendBIN(txCoalesce,chunkLen);
              chunkLen=0;
              g_ws.loop();
            }
          }
        }
        if(chunkLen>0){g_ws.sendBIN(txCoalesce,chunkLen);g_ws.loop();}
      }
    }

    // Only dequeue & transmit while connected; send 1 chunk per loop so g_ws.loop() always reads ACKs
    const UBaseType_t qWaiting=uxQueueMessagesWaiting(sampleQueue);
    if(g_wsConnected&&qWaiting>=12){
      const uint32_t targetBatch=(qWaiting>=36)?24u:12u;
      size_t chunkLen=0;
      uint32_t count=0;
      SampleItem item;
      while(count<targetBatch&&xQueueReceive(sampleQueue,&item,0)==pdTRUE){
        mknet_frame_t f;
        memset(&f,0,sizeof(f));
        f.msg_type=MKNET_MSG_SAMPLE;
        f.flags=(count+1u==targetBatch)?MKNET_FLAG_ACK_REQ:MKNET_FLAG_NONE;
        f.station_id=MK_STATION_NUMERIC_ID;
        f.session_id=g_sessionId;
        f.status_flags=item.statusFlags;
        f.seq_no=++g_seqNo;
        f.esp_ts_us=item.espTsUs;
        f.accel_ug[0]=item.accelUg[0];
        f.accel_ug[1]=item.accelUg[1];
        f.accel_ug[2]=item.accelUg[2];

        ReplaySlot &rs=g_replay[f.seq_no&REPLAY_MASK];
        rs.seqNo=f.seq_no;
        rs.len=mknet_encode(rs.data,sizeof(rs.data),&f,nullptr);
        if(rs.len==MKNET_HDR_SIZE){
          memcpy(txCoalesce+chunkLen,rs.data,MKNET_HDR_SIZE);
          chunkLen+=MKNET_HDR_SIZE;
          count++;
        }
      }
      if(chunkLen>0){
        if(g_ws.sendBIN(txCoalesce,chunkLen))g_sentCount+=count;
        g_ws.loop();
      }
    }

    if(millis()-lastLog>10000){
      lastLog=millis();
      Serial.printf("[MK-Net v2] ws=%s seq=%lu ack=%lu sent=%lu replay=%lu q=%u drop=%lu gaps=%lu rssi=%d heap=%lu\n",
        g_wsConnected?"UP":"DOWN",
        (unsigned long)g_seqNo,(unsigned long)g_ackedSeqNo,(unsigned long)g_sentCount,
        (unsigned long)g_replayCount,(unsigned)uxQueueMessagesWaiting(sampleQueue),
        (unsigned long)discarded,(unsigned long)sensorGaps,WiFi.RSSI(),(unsigned long)ESP.getFreeHeap());
    }

    vTaskDelay(pdMS_TO_TICKS(1));
  }
}

void setup(){
  Serial.begin(460800);initDisplay();Wire.begin(MK_SDA,MK_SCL);Wire.setClock(400000);
  Serial.printf("Selected sensor: %s\n",selectedSensorName());
#if MK_SENSOR_MODE == MK_SENSOR_ADXL335
  initAdxl();
#else
  uint8_t addr=0;
  delay(50);
  for(int attempt=0;attempt<5&&!addr;attempt++){
    for(uint8_t a:{0x6A,0x6B}){
      Wire.beginTransmission(a);
      if(Wire.endTransmission()==0){addr=a;break;}
    }
    if(!addr)delay(50);
  }
  if(!addr){
    Serial.println("NO SENSOR: OLED check only; no samples uploaded. Attach sensor on SDA32/SCL33 and restart.");
    renderDisplay();
    return;
  }
  if(!initLsm6dsv16x(addr))fail("LSM6DSV16X initialization failed");
#endif
  sensorAvailable=true;
  timeval tv;tv.tv_sec=MK_BUILD_EPOCH;tv.tv_usec=0;settimeofday(&tv,nullptr);
  sampleQueue=xQueueCreate(SAMPLE_QUEUE_DEPTH,sizeof(SampleItem));
  if(!sampleQueue)fail("Sample queue allocation failed");
  TaskFunction_t acquisition=MK_SENSOR_MODE==MK_SENSOR_ADXL335?adxlSampleTask:lsmSampleTask;
  if(xTaskCreatePinnedToCore(acquisition,"sample",6144,nullptr,3,nullptr,1)!=pdPASS||
     xTaskCreatePinnedToCore(uploadTask,"upload",16384,nullptr,1,nullptr,0)!=pdPASS)fail("Task allocation failed");
  Serial.println("MK-NET Wi-Fi firmware v5 (MK-Net v2 WSS Binary + Method B): USB diagnostics only");
}

void loop(){renderDisplay();delay(250);}

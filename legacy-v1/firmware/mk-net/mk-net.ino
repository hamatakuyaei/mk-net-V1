// ESP32 -> Wi-Fi -> selfhost HTTPS. OLED uses a separate I2C controller.
#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <NetworkClientSecure.h>
#include <HTTPClient.h>
#include <LSM6DSV16XSensor.h>
#include <esp_timer.h>
#include <sys/time.h>
#include <math.h>
#include "config.h"
#include "trust-roots.h"
#include "sensor-config.h"
#include "oled.h"

constexpr int MK_SDA=32,MK_SCL=33,RATE=120,QUEUE_DEPTH=8;
struct Batch {double startedAt;float samples[RATE][3];};
LSM6DSV16XSensor *sensor;
uint8_t sensorAddress;
QueueHandle_t batches;
volatile bool clockReady=false;
volatile uint32_t clockGeneration=0,discarded=0,sensorGaps=0;
void fail(const char *message){Serial.println(message);while(true)delay(1000);}
double utcMillis(){timeval t;gettimeofday(&t,nullptr);return t.tv_sec*1000.0+t.tv_usec/1000.0;}

bool readRegisters(uint8_t reg,uint8_t *data,size_t length){
  Wire.beginTransmission(sensorAddress);Wire.write(reg);
  if(Wire.endTransmission(false)!=0)return false;
  if(Wire.requestFrom(sensorAddress,(uint8_t)length)!=(int)length)return false;
  for(size_t i=0;i<length;i++)data[i]=Wire.read();return true;
}
uint32_t little32(const uint8_t *p){return uint32_t(p[0])|(uint32_t(p[1])<<8)|(uint32_t(p[2])<<16)|(uint32_t(p[3])<<24);}
void lsmSampleTask(void*){
  Batch batch;int count=0;bool previous=false;
  double lastUs=0,anchorUs=0,anchorUtc=0,nextUs=0;
  float prev[3],sensitivity=0;uint32_t generation=clockGeneration;
  bool haveTimestamp=false,havePending=false;uint8_t timestampSlot=0,pendingSlot=0;
  uint32_t timestamp=0;float pending[3];
  uint8_t fineRaw=0;
  if(sensor->Get_X_Sensitivity(&sensitivity)!=0||sensor->Read_Reg(LSM6DSV16X_INTERNAL_FREQ,&fineRaw)!=0)fail("Sensor sensitivity/clock failed");
  // ST AN5763 sections 6.4 / 9.11: factory trim and a timestamp in each FIFO slot.
  const double tickUs=1e6/(46080.0*(1+.0013*(int8_t)fineRaw));
  const double samplePeriod=tickUs*384.0;
  auto reset=[&](){previous=false;count=0;haveTimestamp=false;havePending=false;sensor->FIFO_Set_Mode(LSM6DSV16X_BYPASS_MODE);sensor->FIFO_Set_Mode(LSM6DSV16X_STREAM_MODE);};
  auto add=[&](const float *values,double us){
    if(previous&&(us<=lastUs||fabs((us-lastUs)-samplePeriod)>3000)){previous=false;count=0;sensorGaps++;}
    if(previous&&count==0&&fabs(utcMillis()-(anchorUtc+(esp_timer_get_time()-anchorUs)/1000.0))>50){previous=false;count=0;sensorGaps++;}
    if(!previous){anchorUs=us;anchorUtc=utcMillis()+(us-esp_timer_get_time())/1000.0;nextUs=us;lastUs=us;for(int a=0;a<3;a++)prev[a]=values[a];}
    while(nextUs<=us){
      if(count==0)batch.startedAt=anchorUtc+(nextUs-anchorUs)/1000.0;
      const double alpha=us==lastUs?1:(nextUs-lastUs)/(us-lastUs);
      for(int a=0;a<3;a++)batch.samples[count][a]=prev[a]+alpha*(values[a]-prev[a]);
      count++;nextUs+=1e6/RATE;
      if(count==RATE){
        if(xQueueSend(batches,&batch,0)!=pdTRUE){Batch dropped;if(xQueueReceive(batches,&dropped,0)==pdTRUE)discarded++;if(xQueueSend(batches,&batch,0)!=pdTRUE)discarded++;}
        count=0;
      }
    }
    for(int a=0;a<3;a++)prev[a]=values[a];lastUs=us;previous=true;
  };
  while(true){
    if(!clockReady){vTaskDelay(pdMS_TO_TICKS(10));continue;}
    if(generation!=clockGeneration){generation=clockGeneration;reset();}
    lsm6dsv16x_fifo_status_t status;
    if(sensor->FIFO_Get_Status(&status)!=0||status.fifo_ovr){sensorGaps++;reset();vTaskDelay(pdMS_TO_TICKS(4));continue;}
    if(!status.fifo_level){vTaskDelay(pdMS_TO_TICKS(4));continue;}
    // Correlate the sensor clock with ESP monotonic time, independently of FIFO
    // polling delays. Unsigned differences also handle the 32-bit timer wrap.
    uint8_t clockBytes[4];const int64_t before=esp_timer_get_time();
    if(!readRegisters(LSM6DSV16X_TIMESTAMP0,clockBytes,4)){sensorGaps++;reset();continue;}
    const int64_t after=esp_timer_get_time();if(after-before>2000){vTaskDelay(1);continue;}
    const double currentUs=(before+after)/2.0;const uint32_t currentTicks=little32(clockBytes);
    for(unsigned i=0;i<status.fifo_level;i++){
      uint8_t entry[7];if(!readRegisters(LSM6DSV16X_FIFO_DATA_OUT_TAG,entry,7)){sensorGaps++;reset();break;}
      const uint8_t tag=entry[0]>>3,slot=(entry[0]>>1)&3;
      if(tag==4){
        timestamp=little32(entry+1);timestampSlot=slot;haveTimestamp=true;
        if(havePending&&pendingSlot==slot){add(pending,currentUs-(int32_t)(currentTicks-timestamp)*tickUs);havePending=false;}
      }else if(tag==2){
        float values[3];for(int a=0;a<3;a++)values[a]=(int16_t)(uint16_t(entry[1+a*2])|(uint16_t(entry[2+a*2])<<8))*sensitivity*.980665f;
        if(haveTimestamp&&timestampSlot==slot)add(values,currentUs-(int32_t)(currentTicks-timestamp)*tickUs);
        else {if(havePending){sensorGaps++;previous=false;count=0;}for(int a=0;a<3;a++)pending[a]=values[a];pendingSlot=slot;havePending=true;}
      }
    }
    vTaskDelay(1);
  }
}
#include "adxl335.h"

bool registeredSensorMatches(const String &response){
  JsonDocument document;if(deserializeJson(document,response))return false;
  const char *model=document["sensor"]["model"]|"";
  const bool modelMatches=MK_SENSOR_MODE==MK_SENSOR_ADXL335?!strcmp(model,"ADXL335"):(!strcmp(model,"LSM6DSV16X")||!strcmp(model,"LSM6DSV16XTR"));
  return modelMatches&&document["sampleRate"].as<int>()==RATE&&fabs(document["sensor"]["rangeG"].as<float>()-(MK_SENSOR_MODE==MK_SENSOR_ADXL335?3:2))<.001;
}

// Session protocol fields are integers; display/status JSON is parsed separately.
int64_t numericField(const String &json,const char *key){
  const String needle=String('"')+key+'"';int p=json.indexOf(needle);if(p<0)return -1;
  p=json.indexOf(':',p+needle.length());if(p<0)return -1;
  const char *start=json.c_str()+p+1;while(*start==' ')start++;
  char *end=nullptr;const int64_t value=strtoll(start,&end,10);return end==start?-1:value;
}
void uploadTask(void*){
  WiFi.mode(WIFI_STA);WiFi.setSleep(false);WiFi.setAutoReconnect(true);
  configTime(0,0,"time.cloudflare.com","time.google.com","pool.ntp.org");
  NetworkClientSecure client;client.setCACert(MK_ROOT_CA);client.setHandshakeTimeout(8);
  HTTPClient http;http.setConnectTimeout(5000);http.setTimeout(5000);http.setReuse(true);
  const String base=String(MK_API_BASE)+"/api/v1/stations/"+MK_STATION_ID;
  uint64_t sequence=0;bool session=false;uint32_t lastAttempt=0,lastLog=0,accepted=0;
  Batch batch;bool pending=false;
  while(true){
    if(WiFi.status()!=WL_CONNECTED){
      if(millis()-lastAttempt>10000||lastAttempt==0){lastAttempt=millis();http.end();session=false;WiFi.disconnect();WiFi.begin(MK_WIFI_SSID,MK_WIFI_PASSWORD);Serial.println("Wi-Fi connecting (2.4 GHz)");}
      vTaskDelay(pdMS_TO_TICKS(500));continue;
    }
    if(!session){
      http.begin(client,base+"/session");http.addHeader("Authorization",String("Bearer ")+MK_STATION_TOKEN);
      const int64_t startUs=esp_timer_get_time();int code=http.GET();const String body=code>0?http.getString():"";
      const int64_t next=numericField(body,"nextSequence"),serverTime=numericField(body,"serverTime");
      http.end();
      if(code!=200||next<0||serverTime<1700000000000LL){Serial.printf("Cloud session unavailable: HTTP %d\n",code);vTaskDelay(pdMS_TO_TICKS(5000));continue;}
      profileMismatch=!registeredSensorMatches(body);
      if(profileMismatch){Serial.printf("Registered sensor profile mismatch; selected %s. Upload stopped.\n",selectedSensorName());vTaskDelay(pdMS_TO_TICKS(10000));continue;}
      const int64_t epochUs=serverTime*1000+(esp_timer_get_time()-startUs)/2;
      timeval tv;tv.tv_sec=epochUs/1000000;tv.tv_usec=epochUs%1000000;settimeofday(&tv,nullptr);
      clockReady=false;xQueueReset(batches);clockGeneration++;clockReady=true;
      sequence=next;session=true;pending=false;
      http.begin(client,base+"/samples");http.setReuse(true);
      Serial.printf("Wi-Fi connected; authenticated HTTPS upload ready; RSSI %d dBm\n",WiFi.RSSI());
    }
    if(!pending){if(xQueueReceive(batches,&batch,pdMS_TO_TICKS(1000))!=pdTRUE)continue;pending=true;}
    if(utcMillis()-batch.startedAt>10000){pending=false;discarded++;continue;}
    String json;json.reserve(6200);char part[192];
    snprintf(part,sizeof(part),"{\"sequence\":%llu,\"startedAt\":%.3f,\"sampleRate\":120,\"unit\":\"gal\",\"sensorModel\":\"%s\",\"samples\":[",(unsigned long long)sequence,batch.startedAt,selectedSensorName());json+=part;
    for(int i=0;i<RATE;i++){snprintf(part,sizeof(part),"%s[%.6f,%.6f,%.6f]",i?",":"",batch.samples[i][0],batch.samples[i][1],batch.samples[i][2]);json+=part;}json+="]}";
    http.addHeader("Authorization",String("Bearer ")+MK_STATION_TOKEN);http.addHeader("Content-Type","application/json");
    const int code=http.POST(json);const String response=code>0?http.getString():"";
    if(code==202){acceptDisplayReading(response);sequence++;accepted++;pending=false;}
    else if(code==409){const int64_t last=numericField(response,"lastSequence");if(last>=0)sequence=last+1;pending=false;discarded++;}
    else {Serial.printf("Upload retry: HTTP %d; queued %u\n",code,(unsigned)uxQueueMessagesWaiting(batches));if(code==400){pending=false;discarded++;if(response.indexOf("sensor model differs")>=0){profileMismatch=true;session=false;http.end();}}if(code==401){session=false;http.end();}vTaskDelay(pdMS_TO_TICKS(2000));}
    if(millis()-lastLog>10000){lastLog=millis();Serial.printf("Accepted %lu batches; queued %u; dropped %lu; sensor gaps %lu\n",(unsigned long)accepted,(unsigned)uxQueueMessagesWaiting(batches),(unsigned long)discarded,(unsigned long)sensorGaps);}
  }
}
void setup(){
  Serial.begin(460800);initDisplay();Wire.begin(MK_SDA,MK_SCL);Wire.setClock(400000);
  Serial.printf("Selected sensor: %s\n",selectedSensorName());
#if MK_SENSOR_MODE == MK_SENSOR_ADXL335
  initAdxl();
#else
  uint8_t addr=0;for(uint8_t a:{0x6A,0x6B}){Wire.beginTransmission(a);if(Wire.endTransmission()==0){addr=a;break;}}
  // Display-only checkout works without a sensor and never uploads synthetic data.
  if(!addr){Serial.println("NO SENSOR: OLED check only; no samples uploaded. Attach sensor on SDA32/SCL33 and restart.");renderDisplay();return;}
  sensorAddress=addr;sensor=new LSM6DSV16XSensor(&Wire,addr<<1);
  if(sensor->begin()!=0||sensor->Enable_X()!=0||sensor->Set_X_FS(2)!=0||sensor->Set_X_ODR(120.f)!=0)fail("Sensor initialization failed");
  if(sensor->FIFO_Set_X_BDR(120.f)!=0||sensor->FIFO_Enable_Timestamp()!=0||sensor->FIFO_Set_Timestamp_Decimation(LSM6DSV16X_TMSTMP_DEC_1)!=0||sensor->FIFO_Set_Mode(LSM6DSV16X_STREAM_MODE)!=0)fail("FIFO initialization failed");
#endif
  sensorAvailable=true;
  // Trusted firmware build time bootstraps certificate validation while SNTP
  // starts. HTTPS session time then anchors UTC; certificate checks stay enabled.
  timeval tv;tv.tv_sec=MK_BUILD_EPOCH;tv.tv_usec=0;settimeofday(&tv,nullptr);
  batches=xQueueCreate(QUEUE_DEPTH,sizeof(Batch));if(!batches)fail("Queue allocation failed");
  TaskFunction_t acquisition=MK_SENSOR_MODE==MK_SENSOR_ADXL335?adxlSampleTask:lsmSampleTask;
  if(xTaskCreatePinnedToCore(acquisition,"sample",6144,nullptr,3,nullptr,1)!=pdPASS||xTaskCreatePinnedToCore(uploadTask,"upload",16384,nullptr,1,nullptr,0)!=pdPASS)fail("Task allocation failed");
  Serial.println("MK-NET Wi-Fi firmware v4: switchable sensor + GM009605; USB diagnostics only");
}
void loop(){renderDisplay();delay(250);}

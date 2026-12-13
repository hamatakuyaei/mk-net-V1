#pragma once
#include <Adafruit_SSD1306.h>
#include "mknet_proto.h"

// A separate hardware controller keeps display traffic off the sensor's Wire bus.
TwoWire displayWire(1);
Adafruit_SSD1306 oled(128,64,&displayWire,-1);
bool oledReady=false,sensorAvailable=false;
volatile bool profileMismatch=false;
portMUX_TYPE displayMux=portMUX_INITIALIZER_UNLOCKED;
struct DisplayReading {float intensity=NAN;char label[4]="--";bool ready=false,clipped=false;uint32_t receivedAt=0;};
DisplayReading displayReading;

void initDisplay(){
  displayWire.begin(21,22,400000);displayWire.setTimeOut(50);
  uint8_t address=0;
  for(uint8_t a:{0x3C,0x3D}){displayWire.beginTransmission(a);if(displayWire.endTransmission()==0){address=a;break;}}
  if(address)oledReady=oled.begin(SSD1306_SWITCHCAPVCC,address,true,false);
  if(!oledReady){Serial.println("OLED not found at 0x3C/0x3D (SDA21/SCL22)");return;}
  oled.clearDisplay();oled.setTextColor(SSD1306_WHITE);oled.setTextSize(1);oled.setCursor(0,0);oled.print("MK-NET v2 starting...");oled.display();
  Serial.printf("OLED ready: SDA21/SCL22 address 0x%02X\n",address);
}

void acceptBinaryDisplayReading(const mknet_shindo_t &sh){
  if(!sh.online)return;
  static const char *const LABELS[10]={"0","1","2","3","4","5-","5+","6-","6+","7"};
  DisplayReading next;
  if(sh.has_intensity&&sh.class_code<10&&sh.intensity_x100>-32768){
    next.intensity=sh.intensity_x100/100.0f;
    snprintf(next.label,sizeof(next.label),"%s",LABELS[sh.class_code]);
  }
  next.ready=sh.ready;next.clipped=sh.clipped;next.receivedAt=millis();
  portENTER_CRITICAL(&displayMux);displayReading=next;portEXIT_CRITICAL(&displayMux);
}

void renderDisplay(){
  if(!oledReady)return;
  DisplayReading reading;portENTER_CRITICAL(&displayMux);reading=displayReading;portEXIT_CRITICAL(&displayMux);
  const bool wifi=WiFi.status()==WL_CONNECTED;
  const bool fresh=reading.receivedAt&&uint32_t(millis()-reading.receivedAt)<10000;
  oled.clearDisplay();oled.setTextColor(SSD1306_WHITE);oled.setTextWrap(false);
  oled.setTextSize(1);oled.setCursor(0,0);oled.print(selectedSensorName());oled.print(" v2");
  oled.setTextSize(4);oled.setCursor(0,13);oled.print(sensorAvailable&&wifi&&fresh&&!reading.clipped&&!profileMismatch?reading.label:"--");
  oled.setTextSize(1);oled.setCursor(0,48);
  if(!sensorAvailable)oled.print("NO SENSOR");
  else if(profileMismatch)oled.print("SENSOR PROFILE ERROR");
  else if(!wifi)oled.print("Wi-Fi disconnected");
  else if(!fresh)oled.print("Waiting for server");
  else if(reading.clipped)oled.print("SENSOR CLIPPED");
  else if(!isfinite(reading.intensity))oled.print("Collecting samples");
  else{oled.print(reading.ready?"I=":"WARMUP I=");oled.print(reading.intensity,1);}
  oled.setCursor(0,57);oled.print(sensorAvailable?MK_STATION_ID:"SENSOR SDA32/SCL33");
  oled.display();
}

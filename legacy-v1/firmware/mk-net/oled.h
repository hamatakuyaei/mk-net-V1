#pragma once
#include <Adafruit_SSD1306.h>
#include <ArduinoJson.h>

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
  oled.clearDisplay();oled.setTextColor(SSD1306_WHITE);oled.setTextSize(1);oled.setCursor(0,0);oled.print("MK-NET starting...");oled.display();
  Serial.printf("OLED ready: SDA21/SCL22 address 0x%02X\n",address);
}

void acceptDisplayReading(const String &response){
  JsonDocument document;
  if(deserializeJson(document,response))return;
  JsonObjectConst status=document["status"];
  DisplayReading next;
  if(status.isNull()||!status["online"].as<bool>())return;
  const char *label=status["class"]|"";
  // The Japanese weak/strong classes are rendered as '-' / '+' on this ASCII font.
  const char *ascii=nullptr;
  if(!strcmp(label,"5弱"))ascii="5-";else if(!strcmp(label,"5強"))ascii="5+";
  else if(!strcmp(label,"6弱"))ascii="6-";else if(!strcmp(label,"6強"))ascii="6+";
  else if(strlen(label)==1&&label[0]>='0'&&label[0]<='7')ascii=label;
  if(ascii&&!status["intensity"].isNull()&&status["intensity"].is<float>()){
    next.intensity=status["intensity"].as<float>();
    if(isfinite(next.intensity))snprintf(next.label,sizeof(next.label),"%s",ascii);
  }
  next.ready=status["ready"].as<bool>();next.clipped=status["clipped"].as<bool>();next.receivedAt=millis();
  portENTER_CRITICAL(&displayMux);displayReading=next;portEXIT_CRITICAL(&displayMux);
}

void renderDisplay(){
  if(!oledReady)return;
  DisplayReading reading;portENTER_CRITICAL(&displayMux);reading=displayReading;portEXIT_CRITICAL(&displayMux);
  const bool wifi=WiFi.status()==WL_CONNECTED;
  const bool fresh=reading.receivedAt&&uint32_t(millis()-reading.receivedAt)<10000;
  oled.clearDisplay();oled.setTextColor(SSD1306_WHITE);oled.setTextWrap(false);
  oled.setTextSize(1);oled.setCursor(0,0);oled.print(selectedSensorName());oled.print(" REF");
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

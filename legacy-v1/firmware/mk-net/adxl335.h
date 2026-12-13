#pragma once

float readAdxlMillivolts(int axis){
  // Discard the first conversion after switching the ADC multiplexer.
  analogReadMilliVolts(ADXL_PINS[axis]);delayMicroseconds(30);
  uint32_t sum=0;
  for(int i=0;i<ADXL_AVERAGES;i++)sum+=analogReadMilliVolts(ADXL_PINS[axis]);
  return float(sum)/ADXL_AVERAGES;
}

void initAdxl(){
  analogReadResolution(12);
  for(int pin:ADXL_PINS){pinMode(pin,INPUT);analogSetPinAttenuation(pin,ADC_11db);}
  delay(250);
  float mv[3];for(int a=0;a<3;a++)mv[a]=readAdxlMillivolts(a);
  Serial.printf("ADXL335 ADC1 X34/Y35/Z36: %.1f / %.1f / %.1f mV (nominal calibration)\n",mv[0],mv[1],mv[2]);
}

void adxlSampleTask(void*){
  Batch batch;int count=0;uint32_t generation=clockGeneration;
  double anchorUtc=0,anchorUs=0,nextUs=0;bool anchored=false;
  uint32_t lastLog=0;int64_t longestRead=0;
  while(true){
    if(!clockReady){anchored=false;count=0;vTaskDelay(pdMS_TO_TICKS(10));continue;}
    if(generation!=clockGeneration){generation=clockGeneration;anchored=false;count=0;}
    if(!anchored){anchorUs=esp_timer_get_time();anchorUtc=utcMillis();nextUs=anchorUs;anchored=true;}
    double remaining=nextUs-esp_timer_get_time();
    if(remaining>1500){vTaskDelay(pdMS_TO_TICKS(1));continue;}
    if(remaining>0)delayMicroseconds((uint32_t)remaining);
    const int64_t before=esp_timer_get_time();
    if(before-nextUs>2000||fabs(utcMillis()-(anchorUtc+(before-anchorUs)/1000.0))>50){count=0;anchored=false;sensorGaps++;continue;}
    float values[3];bool valid=true;
    for(int a=0;a<3;a++){
      const float mv=readAdxlMillivolts(a);
      values[a]=(mv-ADXL_ZERO_MV[a])/ADXL_MV_PER_G[a]*980.665f;
      if(mv<150||mv>3100||!isfinite(values[a])||fabs(values[a])>3*980.665f)valid=false;
    }
    const int64_t elapsed=esp_timer_get_time()-before;
    if(elapsed>longestRead)longestRead=elapsed;
    if(!valid||elapsed>6000){count=0;anchored=false;sensorGaps++;vTaskDelay(pdMS_TO_TICKS(10));continue;}
    if(count==0)batch.startedAt=anchorUtc+(nextUs-anchorUs)/1000.0;
    for(int a=0;a<3;a++)batch.samples[count][a]=values[a];
    nextUs+=1e6/RATE;
    if(++count==RATE){
      if(xQueueSend(batches,&batch,0)!=pdTRUE){Batch dropped;if(xQueueReceive(batches,&dropped,0)==pdTRUE)discarded++;if(xQueueSend(batches,&batch,0)!=pdTRUE)discarded++;}
      count=0;
    }
    if(millis()-lastLog>10000){lastLog=millis();Serial.printf("ADXL335 ADC read max %lld us; gaps %lu\n",(long long)longestRead,(unsigned long)sensorGaps);longestRead=0;}
  }
}

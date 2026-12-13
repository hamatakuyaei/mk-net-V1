#pragma once
// Change this setting, rebuild and upload. Never auto-select a floating analog input.
#define MK_SENSOR_ADXL335 1
#define MK_SENSOR_LSM6DSV16XTR 2
#define MK_SENSOR_MODE MK_SENSOR_LSM6DSV16XTR

#if MK_SENSOR_MODE != MK_SENSOR_ADXL335 && MK_SENSOR_MODE != MK_SENSOR_LSM6DSV16XTR
#error Invalid MK_SENSOR_MODE
#endif

constexpr int ADXL_PINS[3]={34,35,36}; // ADC1: usable while Wi-Fi is active.
// Nominal values for the supplied 50 Hz module powered from 3V3.
// Replace each axis with measured +/-1g calibration values for quantitative work.
constexpr float ADXL_ZERO_MV[3]={1650,1650,1650};
constexpr float ADXL_MV_PER_G[3]={330,330,330};
constexpr int ADXL_AVERAGES=8;
inline const char *selectedSensorName(){
  return MK_SENSOR_MODE==MK_SENSOR_ADXL335?"ADXL335":"LSM6DSV16XTR";
}

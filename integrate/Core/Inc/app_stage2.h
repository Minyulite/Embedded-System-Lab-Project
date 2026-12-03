#ifndef APP_STAGE2_H
#define APP_STAGE2_H

/* Stage 2 sends a small telemetry frame over STM32 USART1 once per second.
 * The original app_stage1.c continues measuring sensors and printing USART2.
 */
void AppStage2_Init(void);
void AppStage2_Loop(void);

/* USART1 RX interrupt hook: receives "@B,<ms>*CS" buzzer test commands
 * from the ESP32. Called from USART1_IRQHandler in stm32f4xx_it.c. */
void AppStage2_UartRxIrq(void);

#endif /* APP_STAGE2_H */

#ifndef APP_STAGE2_H
#define APP_STAGE2_H

/* Stage 5: keep Stage 2 summary frames at 1 Hz; additionally transmit
 * batches of up to 10 raw IR/RED MAX30100 pairs about every 100 ms.
 */
void AppStage2_Init(void);
void AppStage2_Loop(void);

/* USART1 RX interrupt hook: receives "@B,<ms>*CS" buzzer test commands
 * from the ESP32. Called from USART1_IRQHandler in stm32f4xx_it.c. */
void AppStage2_UartRxIrq(void);

#endif /* APP_STAGE2_H */

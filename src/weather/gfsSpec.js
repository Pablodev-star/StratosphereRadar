// GFS data layout shared by the worker, the weather service and the shaders.
export const LEVELS = [1000, 975, 950, 925, 900, 850, 800, 750, 700, 650, 600, 550, 500, 450, 400, 350, 300, 250, 200, 150, 100];
export const NLAYERS = 6;
// layer/channel meaning (all in SI-ish units):
// L0 low, mid, high, convective cloud fraction (0..1)
// L1 convective cloud base m, convective top m, CAPE J/kg, composite reflectivity dBZ
// L2 precip mm/h, convective precip mm/h, 2 m temperature °C, freezing level m
// L3 u10, v10, u850, v850 (m/s)
// L4 u500, v500, u250, v250 (m/s)
// L5 low cloud base m, visibility m, MSL pressure hPa, ceiling m

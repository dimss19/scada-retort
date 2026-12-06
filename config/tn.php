<?php

return [
    'serial_port' => env('TN_SERIAL_PORT', 'AUTO'),
    'baudrate' => env('TN_BAUDRATE', 115200),
    'parity' => env('TN_PARITY', 'N'),
    'stopbits' => env('TN_STOPBITS', 2),
    'timeout' => env('TN_TIMEOUT', 1),
    'poll_interval' => env('TN_POLL_INTERVAL', 1),
];

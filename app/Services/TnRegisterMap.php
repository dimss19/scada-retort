<?php

namespace App\Services;

class TnRegisterMap
{
    public static array $modelFeatures = [
        'TNS' => ['max_alarm' => 2, 'max_di' => 2, 'has_ct' => true, 'ct_count' => 1, 'has_3rd_display' => false],
        'TNH' => ['max_alarm' => 4, 'max_di' => 4, 'has_ct' => true, 'ct_count' => 1, 'has_3rd_display' => true],
        'TNL' => ['max_alarm' => 6, 'max_di' => 6, 'has_ct' => true, 'ct_count' => 2, 'has_3rd_display' => true],
    ];

    public static array $monitoringRegisters = [
        ['address' => 301001, 'offset' => 1000, 'name' => 'pv', 'label' => 'Present Value'],
        ['address' => 301002, 'offset' => 1001, 'name' => 'decimal_point', 'label' => 'Decimal Point'],
        ['address' => 301003, 'offset' => 1002, 'name' => 'display_unit', 'label' => 'Display Unit'],
        ['address' => 301004, 'offset' => 1003, 'name' => 'sv', 'label' => 'Set Value'],
        ['address' => 301005, 'offset' => 1004, 'name' => 'heating_mv', 'label' => 'Heating MV'],
        ['address' => 301006, 'offset' => 1005, 'name' => 'cooling_mv', 'label' => 'Cooling MV'],
        // status flags are at 301008
        ['address' => 301008, 'offset' => 1007, 'name' => 'status_flag', 'label' => 'Status Flag'],
        // alarms are at 301012
        ['address' => 301012, 'offset' => 1011, 'name' => 'alarm_status', 'label' => 'Alarm Status'],
        // events at 301011
        ['address' => 301011, 'offset' => 1010, 'name' => 'event_status', 'label' => 'Event Status'],
        // ct1 and ct2 at 301013 and 301014
        ['address' => 301013, 'offset' => 1012, 'name' => 'ct1_current', 'label' => 'CT1 Current'],
        ['address' => 301014, 'offset' => 1013, 'name' => 'ct2_current', 'label' => 'CT2 Current'],
        ['address' => 301020, 'offset' => 1019, 'name' => 'pattern_current', 'label' => 'Current Pattern'],
        ['address' => 301021, 'offset' => 1020, 'name' => 'step_current', 'label' => 'Current Step'],
        ['address' => 301022, 'offset' => 1021, 'name' => 'process_time', 'label' => 'Process Time'],
        ['address' => 301024, 'offset' => 1023, 'name' => 'rest_time', 'label' => 'Rest Time'],
    ];

    public static array $holdingGroups = [
        'operation' => [
            ['address' => 400001, 'offset' => 0, 'name' => 'run_stop', 'label' => 'RUN/STOP', 'min' => 0, 'max' => 1, 'default' => 1, 'options' => [0 => 'RUN', 1 => 'STOP']],
            ['address' => 400002, 'offset' => 1, 'name' => 'timer_pause', 'label' => 'Timer PAUS/CONT', 'min' => 0, 'max' => 1, 'default' => 0, 'options' => [0 => 'CONT', 1 => 'PAUS']],
            ['address' => 400003, 'offset' => 2, 'name' => 'auto_manual', 'label' => 'Auto/Manual', 'min' => 0, 'max' => 1, 'default' => 0, 'options' => [0 => 'AUTO', 1 => 'MANUAL']],
            ['address' => 400004, 'offset' => 3, 'name' => 'manual_mv', 'label' => 'Manual Heating MV', 'min' => 0, 'max' => 1000, 'default' => 0],
            ['address' => 400005, 'offset' => 4, 'name' => 'manual_cooling_mv', 'label' => 'Manual Cooling MV', 'min' => 0, 'max' => 1000, 'default' => 0],
            ['address' => 400006, 'offset' => 5, 'name' => 'set_value', 'label' => 'Target SV', 'min' => -1999, 'max' => 9999, 'default' => 0],
            ['address' => 400007, 'offset' => 6, 'name' => 'operation_mode', 'label' => 'Operation Mode', 'min' => 0, 'max' => 1, 'default' => 1, 'options' => [0 => 'FIX', 1 => 'PROG']],
            ['address' => 400008, 'offset' => 7, 'name' => 'pid_2dof_select', 'label' => '2-DOF PID Control', 'min' => 0, 'max' => 1, 'default' => 1, 'options' => [0 => 'OFF', 1 => 'ON']],
        ],
        'pid' => [
            ['address' => 400101, 'offset' => 100, 'name' => 'at_execute', 'label' => 'Auto-Tuning Execute', 'min' => 0, 'max' => 1, 'default' => 0, 'options' => [0 => 'OFF', 1 => 'ON']],
            ['address' => 400102, 'offset' => 101, 'name' => 'at_mode', 'label' => 'Auto-Tuning Mode', 'min' => 0, 'max' => 1, 'default' => 0, 'options' => [0 => 'TUN1', 1 => 'TUN2']],
        ],
        'pattern' => [
            ['address' => 400201, 'offset' => 200, 'name' => 'time_unit', 'label' => 'Time Unit', 'options' => [0 => 'MM.SS', 1 => 'HH.MM']],
            ['address' => 400202, 'offset' => 201, 'name' => 'start_condition', 'label' => 'Start Condition', 'options' => [0 => 'SSV', 1 => 'SPV']],
            ['address' => 400203, 'offset' => 202, 'name' => 'wait_width', 'label' => 'Wait Width', 'min' => 0, 'max' => 9999],
            ['address' => 400204, 'offset' => 203, 'name' => 'wait_time', 'label' => 'Wait Time', 'min' => 0, 'max' => 9960],
            ['address' => 400205, 'offset' => 204, 'name' => 'pattern_number', 'label' => 'Pattern Number', 'min' => 0, 'max' => 9],
            ['address' => 400206, 'offset' => 205, 'name' => 'repetitions', 'label' => 'Repetitions', 'min' => 0, 'max' => 10000],
            ['address' => 400207, 'offset' => 206, 'name' => 'end_state', 'label' => 'End State', 'options' => [0 => 'STOP', 1 => 'HOLD', 2 => 'NEXT', 3 => 'PRE']],
            ['address' => 400208, 'offset' => 207, 'name' => 'pid_select', 'label' => 'PID Select', 'min' => 0, 'max' => 7],
            ['address' => 400209, 'offset' => 208, 'name' => 'step_quantity', 'label' => 'Step Quantity', 'min' => 0, 'max' => 20],
        ],
    ];

    public static function decodeStatusFlag($value)
    {
        return [
            'prog_status' => (bool)($value & (1 << 0)),  // Bit 0: 100017 PROG
            'wait_status' => (bool)($value & (1 << 1)),  // Bit 1: 100018 WAIT
            'hba1_active' => (bool)($value & (1 << 2)),  // Bit 2: 100019 HBA1
            'hba2_active' => (bool)($value & (1 << 3)),  // Bit 3: 100020 HBA2
            'out1_active' => (bool)($value & (1 << 4)),  // Bit 4: 100021 OUT1 (Heater)
            'out2_active' => (bool)($value & (1 << 5)),  // Bit 5: 100022 OUT2 (Cooler)
            'at_running'  => (bool)($value & (1 << 6)),  // Bit 6: 100023 AT
            'auto_manual' => (bool)($value & (1 << 7)),  // Bit 7: 100024 MAN (0: AUTO, 1: MANUAL)
            'run_status'  => (bool)($value & (1 << 8)),  // Bit 8: 100025 STOP indicator (1: STOP, 0: RUN)
            'hold_status' => (bool)($value & (1 << 9)),  // Bit 9: 100026 HOLD
        ];
    }
}

import React, { useState } from 'react';
import { Head, Link } from '@inertiajs/react';
import { AlertTriangle, Play, Square, RotateCcw, Sliders, Wrench } from 'lucide-react';
import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import { ScadaCanvas, ScadaMapping, SensorData } from '@/types';
import { RetortEvent, RetortTelemetry } from '@/Pages/Tn/retortTelemetry';
import TnNormalMonitor from './TnNormalMonitor';
import BrowserConnectionBar from './BrowserConnectionBar';
import RetortIndustrialHmi from './RetortIndustrialHmi';

interface Props {
    controller: any;
    telemetry: RetortTelemetry;
    events: RetortEvent[];
    history: any[];
    mappings: ScadaMapping[];
    canvas?: ScadaCanvas | null;
    sensorData?: SensorData;
    isOnline: boolean;
    commandPending: 'run' | 'stop' | 'reset' | null;
    lastUpdate: string;
    activeTab: 'monitor' | 'scada';
    processInfo?: { id: number; start: string | null } | null;
    onTabChange: (tab: 'monitor' | 'scada') => void;
    onRun: () => void;
    onStop: () => void;
    onResetAlarm: () => void;
    onSetSv?: (sv: number) => void;
    onAutoTune?: () => void;
    onSetMode?: (manual: boolean) => void;
}

export default function RetortMonitorShell(props: Props) {
    const { controller, telemetry, isOnline } = props;
    const controllerName = controller.name || `Controller #${controller.id}`;
    const controllerModel = (controller.model_type || 'TN').toUpperCase();
    const maxAlarms = controllerModel.includes('TNS') ? 2 : controllerModel.includes('TNL') ? 6 : 4;
    const [svInput, setSvInput] = useState<string>('');

    const handleSvSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const num = parseFloat(svInput);
        if (Number.isFinite(num) && props.onSetSv) {
            props.onSetSv(num);
            setSvInput('');
        }
    };

    return (
        <AuthenticatedLayout>
            <Head title={`Monitor Retort - ${controllerName}`} />
            <div className="py-8">
                <div className="mx-auto max-w-[1600px] space-y-6 px-4 sm:px-6 lg:px-8">
                    {/* Koneksi USB langsung (Web Serial) */}
                    <BrowserConnectionBar
                        controllerId={controller.id}
                        slaveId={controller.slave_id ?? 1}
                    />

                    {/* Sensor Fault Banner (OPEN / HHHH / LLLL) sesuai UI_FEATURES_TN_SERIES.md */}
                    {telemetry.sensorFault && (
                        <div className="rounded-2xl border-2 border-rose-400 bg-rose-50 px-5 py-3.5 text-xs font-black text-rose-800 flex items-center gap-3 shadow-sm">
                            <AlertTriangle size={18} className="text-rose-600 shrink-0 animate-pulse" />
                            <span>
                                PERINGATAN SENSOR ERROR: {telemetry.sensorFault}. Periksa kabel thermocouple / RTD sebelum melanjutkan operasi!
                            </span>
                        </div>
                    )}

                    {props.processInfo && (
                        <div className="rounded-2xl border border-emerald-300 bg-emerald-50 px-5 py-3 text-xs font-bold text-emerald-800">
                            Proses #{props.processInfo.id} berjalan
                            {props.processInfo.start
                                ? ` sejak ${new Date(props.processInfo.start).toLocaleString('id-ID')}`
                                : ''}
                            {' '}— grafik & log otomatis direset untuk proses ini.
                        </div>
                    )}

                    {/* Navigation Tabs */}
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 pb-3">
                        <div className="flex items-center gap-3">
                            <button
                                type="button"
                                onClick={() => props.onTabChange('monitor')}
                                className={`rounded-xl px-5 py-2.5 text-xs font-black transition-all shadow-sm ${
                                    props.activeTab === 'monitor'
                                        ? 'bg-gradient-to-r from-amber-400 to-yellow-500 text-slate-950 shadow-md border-none'
                                        : 'bg-white text-slate-700 border border-slate-200 hover:bg-blue-50 hover:text-blue-800'
                                }`}
                            >
                                Monitoring Dashboard
                            </button>
                            <button
                                type="button"
                                onClick={() => props.onTabChange('scada')}
                                className={`rounded-xl px-5 py-2.5 text-xs font-black transition-all shadow-sm flex items-center gap-2 ${
                                    props.activeTab === 'scada'
                                        ? 'bg-blue-700 text-white shadow-md border-none'
                                        : 'bg-white text-slate-700 border border-slate-200 hover:bg-blue-50 hover:text-blue-800'
                                }`}
                            >
                                <span>SCADA View</span>
                            </button>
                        </div>

                        <div className="flex items-center gap-2 text-xs font-bold text-slate-500">
                            <span>Fase: <strong className="text-slate-800">{telemetry.phase}</strong></span>
                            <span>•</span>
                            <span>Update: <strong className="text-slate-700">{props.lastUpdate}</strong></span>
                        </div>
                    </div>

                    {props.activeTab === 'monitor' ? (
                        <div className="space-y-6">
                            {/* Quick Control & Status Indicators Bar (UI_FEATURES_TN_SERIES.md Sec. 3) */}
                            <section className="rounded-3xl border border-slate-200/90 bg-white/95 p-5 shadow-md backdrop-blur-xl">
                                <div className="flex flex-wrap items-center justify-between gap-4">
                                    {/* Status LEDs: OUT1, OUT2, AT, AUTO/MAN, AL1..AL6 */}
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className={`rounded-lg border px-2.5 py-1 text-[11px] font-black ${
                                            telemetry.out1Active
                                                ? 'bg-amber-100 text-amber-900 border-amber-400'
                                                : 'bg-slate-100 text-slate-400 border-slate-200'
                                        }`}>
                                            OUT1 {telemetry.out1Active ? 'ON' : 'OFF'}
                                        </span>
                                        <span className={`rounded-lg border px-2.5 py-1 text-[11px] font-black ${
                                            telemetry.out2Active
                                                ? 'bg-cyan-100 text-cyan-900 border-cyan-400'
                                                : 'bg-slate-100 text-slate-400 border-slate-200'
                                        }`}>
                                            OUT2 {telemetry.out2Active ? 'ON' : 'OFF'}
                                        </span>
                                        <span className={`rounded-lg border px-2.5 py-1 text-[11px] font-black ${
                                            telemetry.atRunning
                                                ? 'bg-indigo-100 text-indigo-900 border-indigo-400 animate-pulse'
                                                : 'bg-slate-100 text-slate-400 border-slate-200'
                                        }`}>
                                            AT {telemetry.atRunning ? 'RUN' : 'OFF'}
                                        </span>
                                        <span className={`rounded-lg border px-2.5 py-1 text-[11px] font-black ${
                                            telemetry.automatic
                                                ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                                : 'bg-amber-100 text-amber-900 border-amber-400'
                                        }`}>
                                            {telemetry.automatic ? 'AUTO' : 'MANUAL'}
                                        </span>

                                        <span className="mx-1 h-5 w-px bg-slate-200" />

                                        {Array.from({ length: maxAlarms }, (_, idx) => {
                                            const alKey = `AL${idx + 1}`;
                                            const active = telemetry.activeAlarms.includes(alKey);
                                            return (
                                                <span
                                                    key={alKey}
                                                    className={`rounded-lg border px-2 py-1 text-[10px] font-black ${
                                                        active
                                                            ? 'bg-rose-600 text-white border-rose-700 animate-pulse shadow-sm'
                                                            : 'bg-slate-50 text-slate-400 border-slate-200'
                                                    }`}
                                                >
                                                    {alKey}
                                                </span>
                                            );
                                        })}
                                    </div>

                                    {/* Quick Action Buttons */}
                                    <div className="flex flex-wrap items-center gap-2">
                                        {props.onSetSv && (
                                            <form onSubmit={handleSvSubmit} className="flex items-center gap-1.5">
                                                <input
                                                    type="number"
                                                    step="0.1"
                                                    value={svInput}
                                                    onChange={(e) => setSvInput(e.target.value)}
                                                    placeholder={telemetry.targetTemperature !== null ? `${telemetry.targetTemperature.toFixed(1)} °C` : 'SV °C'}
                                                    className="w-24 rounded-xl border-slate-300 bg-slate-50 px-2.5 py-1.5 font-mono text-xs font-bold text-slate-900 focus:border-blue-600 focus:ring-blue-600"
                                                />
                                                <button
                                                    type="submit"
                                                    disabled={!svInput}
                                                    className="rounded-xl bg-blue-700 hover:bg-blue-800 disabled:opacity-40 px-3 py-2 text-xs font-black text-white transition-all cursor-pointer"
                                                >
                                                    Set SV
                                                </button>
                                            </form>
                                        )}
                                        <button
                                            type="button"
                                            disabled={props.commandPending !== null}
                                            onClick={props.onRun}
                                            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 px-3.5 py-2 text-xs font-black text-white shadow-sm transition-all cursor-pointer"
                                        >
                                            <Play size={13} /> {props.commandPending === 'run' ? 'Proses...' : 'RUN'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={props.commandPending !== null}
                                            onClick={props.onStop}
                                            className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 px-3.5 py-2 text-xs font-black text-white shadow-sm transition-all cursor-pointer"
                                        >
                                            <Square size={13} /> {props.commandPending === 'stop' ? 'Proses...' : 'STOP'}
                                        </button>
                                        {props.onSetMode && (
                                            <button
                                                type="button"
                                                onClick={() => props.onSetMode?.(telemetry.automatic)}
                                                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 px-3 py-2 text-xs font-black text-slate-700 transition-all cursor-pointer"
                                                title="Ganti mode AUTO / MANUAL (400003)"
                                            >
                                                <Sliders size={13} /> {telemetry.automatic ? 'Ke Manual' : 'Ke Auto'}
                                            </button>
                                        )}
                                        {props.onAutoTune && (
                                            <button
                                                type="button"
                                                onClick={props.onAutoTune}
                                                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 px-3 py-2 text-xs font-black text-indigo-800 transition-all cursor-pointer"
                                            >
                                                <Wrench size={13} /> Auto-Tune
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            disabled={props.commandPending !== null}
                                            onClick={props.onResetAlarm}
                                            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 disabled:opacity-50 px-3 py-2 text-xs font-black text-amber-900 transition-all cursor-pointer"
                                        >
                                            <RotateCcw size={13} /> Reset Alarm
                                        </button>
                                    </div>
                                </div>
                            </section>

                            <TnNormalMonitor
                                controllerId={controller.id}
                                controllerModel={controllerModel}
                                telemetry={telemetry}
                                history={props.history}
                                isOnline={isOnline}
                            />
                        </div>
                    ) : (
                        <section className="overflow-hidden rounded-3xl border border-slate-200/90 bg-[#060b18] shadow-2xl backdrop-blur-xl">
                            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-[#0b1329] px-6 py-4 text-white">
                                <div>
                                    <h2 className="font-black text-white text-lg tracking-wide">Panel SCADA Mesin Retort & Boiler</h2>
                                    <p className="text-xs font-semibold text-blue-300 mt-0.5">Monitoring kontroler real-time {controllerName}.</p>
                                </div>
                                <div className="flex items-center gap-3">
                                    <Link
                                        href={route('tn.scada.edit', controller.id)}
                                        className="rounded-xl border border-blue-500/40 bg-blue-900/40 hover:bg-blue-800/60 px-3.5 py-1.5 text-xs font-black text-blue-200 transition-colors"
                                    >
                                        SCADA Editor
                                    </Link>
                                    <span className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-black tracking-wider ${isOnline ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shadow-[0_0_10px_rgba(16,185,129,0.3)]' : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'}`}>
                                        <span className={`h-2 w-2 rounded-full ${isOnline ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'}`}></span>
                                        {isOnline ? 'REALTIME LIVE' : 'OFFLINE'}
                                    </span>
                                </div>
                            </div>
                            <div className={`p-4 sm:p-6 bg-[#040816] transition-all ${!isOnline ? 'opacity-65 grayscale' : ''}`}>
                                <RetortIndustrialHmi
                                    controllerName={controllerName}
                                    controllerModel={controllerModel}
                                    sensorData={props.sensorData}
                                    telemetry={telemetry}
                                    isOnline={isOnline}
                                />
                            </div>
                        </section>
                    )}
                </div>
            </div>
        </AuthenticatedLayout>
    );
}

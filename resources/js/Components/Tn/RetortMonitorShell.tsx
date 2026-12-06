import React from 'react';
import { Head, Link } from '@inertiajs/react';
import { AlertTriangle } from 'lucide-react';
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

                    {/* Sensor Fault Banner (OPEN / HHHH / LLLL) */}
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
                        <TnNormalMonitor
                            controllerId={controller.id}
                            controllerModel={controllerModel}
                            telemetry={telemetry}
                            history={props.history}
                            isOnline={isOnline}
                        />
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

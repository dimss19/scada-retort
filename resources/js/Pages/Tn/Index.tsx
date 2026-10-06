import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import { Head, Link, router } from '@inertiajs/react';

interface ControllerItem {
    id: number;
    name: string;
    slave_id: number;
    serial_port: string | null;
    is_online: boolean;
}

export default function Index({ controllers = [] }: { controllers?: ControllerItem[] }) {
    return (
        <AuthenticatedLayout>
            <Head title="Pilih Controller" />

            <main className="p-4 sm:p-8 lg:p-12 max-w-7xl mx-auto">
                <div className="mb-10 max-w-3xl rounded-3xl border border-slate-200/90 bg-white/95 p-8 shadow-lg backdrop-blur-xl">
                    <h1 className="text-3xl font-black tracking-tight text-slate-900 sm:text-4xl">Pilih Controller</h1>
                    <p className="mt-3 text-base text-slate-600 leading-relaxed">Pilih controller untuk langsung membuka halaman monitoring realtime.</p>
                </div>

                {controllers.length === 0 ? (
                    <div className="rounded-3xl border border-dashed border-slate-300 bg-white/95 p-12 text-center shadow-lg">
                        <p className="text-xl font-black text-slate-900">Belum ada controller terdaftar.</p>
                        <p className="mt-2 text-sm text-slate-600">Daftarkan controller TN terlebih dahulu.</p>
                    </div>
                ) : (
                    <div className="grid gap-6 md:grid-cols-3">
                        {controllers.map((controller) => (
                            <div
                                key={controller.id}
                                className="group relative flex min-h-64 flex-col justify-between overflow-hidden rounded-3xl border border-slate-200/90 bg-white/95 p-8 text-left shadow-lg backdrop-blur-xl transition-all duration-300 hover:-translate-y-2 hover:border-amber-400 hover:shadow-2xl"
                            >
                                <div className="absolute -right-14 -top-14 h-40 w-40 rounded-full bg-blue-100/60 transition-transform duration-500 group-hover:scale-150 pointer-events-none" />
                                <div>
                                    <span className={`inline-block rounded-xl border px-3.5 py-1 text-xs font-extrabold uppercase tracking-[0.2em] ${
                                        controller.is_online
                                            ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                            : 'bg-slate-100 border-slate-200 text-slate-500'
                                    }`}>
                                        {controller.is_online ? 'Online' : 'Offline'}
                                    </span>
                                    <h2 className="mt-5 text-3xl font-black tracking-tight text-slate-900 group-hover:text-blue-700 transition-colors">{controller.name}</h2>
                                    <p className="mt-2 font-mono text-sm text-slate-600">Slave {controller.slave_id} · {controller.serial_port || 'Auto port'}</p>
                                </div>
                                <div className="mt-8 flex gap-2">
                                    <Link
                                        href={route('tn.monitor', controller.id)}
                                        className="flex-1 inline-flex items-center justify-center rounded-xl bg-gradient-to-r from-amber-400 to-yellow-500 px-4 py-3 text-sm font-extrabold text-slate-950 shadow-md hover:from-yellow-300 hover:to-amber-400 transition-all"
                                    >
                                        <span>Buka Monitoring</span>
                                    </Link>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (confirm(`Hapus ${controller.name}?`)) {
                                                router.delete(route('tn.destroy', controller.id));
                                            }
                                        }}
                                        className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-extrabold text-rose-700 hover:bg-rose-100 transition-all"
                                    >
                                        Hapus
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </main>
        </AuthenticatedLayout>
    );
}

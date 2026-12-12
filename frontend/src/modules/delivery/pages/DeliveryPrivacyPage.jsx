import React from 'react';
import { ChevronLeft, Shield } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useSettings } from '@core/context/SettingsContext';
import { LEGAL_UPDATED, PrivacyBody } from '@shared/components/legal/legalContent';

/**
 * Privacy Policy page for Delivery Boys.
 * Content is authored by admin via Settings → Legal Content → Delivery Boy → Privacy Policy.
 * Falls back to the shared static PrivacyBody if no CMS content exists.
 */
const DeliveryPrivacyPage = () => {
    const navigate = useNavigate();
    const { settings } = useSettings();
    const appName = settings?.appName || 'App';
    const cmsContent = settings?.legalContent?.deliveryPrivacyPolicy || '';

    return (
        <div className="min-h-screen bg-slate-50 font-sans pb-10">
            {/* Header */}
            <div className="bg-white sticky top-0 z-30 px-4 py-3 flex items-center gap-1 shadow-sm">
                <button
                    onClick={() => navigate(-1)}
                    className="p-2 -ml-2 rounded-full hover:bg-slate-100 transition-colors"
                >
                    <ChevronLeft size={24} className="text-slate-600" />
                </button>
                <h1 className="text-lg font-black text-slate-800">Privacy Policy</h1>
            </div>

            <div className="p-5 max-w-3xl mx-auto space-y-6">
                <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100">
                    <div className="flex items-center gap-4 mb-6">
                        <div className="h-12 w-12 rounded-2xl bg-amber-50 flex items-center justify-center text-amber-600">
                            <Shield size={24} />
                        </div>
                        <div>
                            <h2 className="text-xl font-bold text-slate-800">Privacy Policy</h2>
                            <p className="text-xs text-slate-500 font-medium">Delivery Partner — Last updated: {LEGAL_UPDATED}</p>
                        </div>
                    </div>

                    {cmsContent ? (
                        <div
                            className="cms-content"
                            dangerouslySetInnerHTML={{ __html: cmsContent }}
                        />
                    ) : (
                        <PrivacyBody appName={appName} />
                    )}
                </div>
            </div>
        </div>
    );
};

export default DeliveryPrivacyPage;

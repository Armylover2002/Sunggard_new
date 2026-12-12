import React, { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, Bell, Smartphone, Moon, Globe, ChevronRight } from "lucide-react";
// CAR WASH DISABLED — Sparkles, Truck, Store
import Button from "@/shared/components/ui/Button";
import Card from "@/shared/components/ui/Card";
import { toast } from "sonner";
import LanguagePicker from "@shared/components/LanguagePicker";
import { languageLabel, DEFAULT_LANGUAGE_CODE } from "@shared/constants/languages";
import { getPushLanguage } from "@shared/services/pushLanguageApi";

const Settings = () => {
  const navigate = useNavigate();

  const [settings, setSettings] = useState({
    pushNotifications: true,
    emailAlerts: false,
    sound: true,
    vibration: true,
    darkMode: false,
  });
  const [language, setLanguage] = useState(DEFAULT_LANGUAGE_CODE);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    getPushLanguage().then(setLanguage).catch(() => {});
  }, []);

  const toggleSetting = (key) => {
    setSettings((prev) => ({ ...prev, [key]: !prev[key] }));
    toast.success("Settings updated");
  };

  return (
    <div className="min-h-screen bg-gray-50 pb-24">
      <LanguagePicker open={pickerOpen} value={language} onClose={() => setPickerOpen(false)} onChange={setLanguage} />
      {/* Header */}
      <div className="bg-white shadow-sm sticky top-0 z-10">
        <div className="flex items-center p-4">
          <button 
            onClick={() => navigate(-1)} 
            className="p-2 rounded-full hover:bg-gray-100 transition-colors mr-2"
          >
            <ArrowLeft size={20} className="text-gray-600" />
          </button>
          <h1 className="ds-h3 text-gray-900">App Settings</h1>
        </div>
      </div>

      <div className="p-4 max-w-lg mx-auto space-y-6">
        {/* Services Preferences */}
        <section>
          <h2 className="text-sm uppercase font-bold text-gray-500 mb-3 tracking-wider ml-1">Services Settings</h2>
          <Card className="divide-y divide-gray-100">
            {/* Every rider is Porter-only now, so parcel delivery is always on and not a toggle. */}

            {/* CAR WASH DISABLED — doorstep wash service toggle
            <div 
              className="p-4 flex justify-between items-center cursor-pointer" 
              onClick={() => handleToggleService('isCarWashService', user?.isCarWashService)}
            >
              <div className="flex items-center">
                <Sparkles size={20} className="text-cyan-600 mr-3" />
                <div>
                  <h4 className="font-semibold text-gray-800">Doorstep Car Wash</h4>
                  <p className="text-xs text-gray-400">Receive local vehicle wash requests</p>
                </div>
              </div>
              <div className={`w-12 h-6 rounded-full p-1 transition-colors duration-200 ease-in-out ${user?.isCarWashService ? 'bg-primary' : 'bg-gray-300'}`}>
                <div className={`bg-white w-4 h-4 rounded-full shadow-sm transform transition-transform duration-200 ease-in-out ${user?.isCarWashService ? 'translate-x-6' : 'translate-x-0'}`} />
              </div>
            </div>
            */}
          </Card>
        </section>

        {/* Notifications */}
        <section>
          <h2 className="text-sm uppercase font-bold text-gray-500 mb-3 tracking-wider ml-1">Notifications</h2>
          <Card className="divide-y divide-gray-100">
            <div className="p-4 flex justify-between items-center cursor-pointer" onClick={() => toggleSetting('pushNotifications')}>
              <div className="flex items-center">
                <Bell size={20} className="text-gray-400 mr-3" />
                <div>
                  <h4 className="font-medium text-gray-800">Push Notifications</h4>
                </div>
              </div>
              <div className={`w-12 h-6 rounded-full p-1 transition-colors duration-200 ease-in-out ${settings.pushNotifications ? 'bg-primary' : 'bg-gray-300'}`}>
                <div className={`bg-white w-4 h-4 rounded-full shadow-sm transform transition-transform duration-200 ease-in-out ${settings.pushNotifications ? 'translate-x-6' : 'translate-x-0'}`} />
              </div>
            </div>
            
            <div className="p-4 flex justify-between items-center cursor-pointer" onClick={() => toggleSetting('sound')}>
              <div className="flex items-center">
                <Smartphone size={20} className="text-gray-400 mr-3" />
                <div>
                  <h4 className="font-medium text-gray-800">Sound & Vibration</h4>
                </div>
              </div>
              <div className={`w-12 h-6 rounded-full p-1 transition-colors duration-200 ease-in-out ${settings.sound ? 'bg-primary' : 'bg-gray-300'}`}>
                <div className={`bg-white w-4 h-4 rounded-full shadow-sm transform transition-transform duration-200 ease-in-out ${settings.sound ? 'translate-x-6' : 'translate-x-0'}`} />
              </div>
            </div>
          </Card>
        </section>

        {/* General */}
        <section>
          <h2 className="text-sm uppercase font-bold text-gray-500 mb-3 tracking-wider ml-1">General</h2>
          <Card className="divide-y divide-gray-100">
            <div onClick={() => setPickerOpen(true)} className="p-4 flex justify-between items-center cursor-pointer hover:bg-gray-50 transition-colors">
              <div className="flex items-center">
                <Globe size={20} className="text-gray-400 mr-3" />
                <div>
                  <h4 className="font-medium text-gray-800">Language</h4>
                  <p className="text-xs text-gray-500">{languageLabel(language)}</p>
                </div>
              </div>
              <ChevronRight size={20} className="text-gray-300" />
            </div>

            <div className="p-4 flex justify-between items-center cursor-pointer" onClick={() => toggleSetting('darkMode')}>
              <div className="flex items-center">
                <Moon size={20} className="text-gray-400 mr-3" />
                <div>
                  <h4 className="font-medium text-gray-800">Dark Mode</h4>
                  <p className="text-xs text-gray-500">Easier on the eyes at night</p>
                </div>
              </div>
              <div className={`w-12 h-6 rounded-full p-1 transition-colors duration-200 ease-in-out ${settings.darkMode ? 'bg-primary' : 'bg-gray-300'}`}>
                <div className={`bg-white w-4 h-4 rounded-full shadow-sm transform transition-transform duration-200 ease-in-out ${settings.darkMode ? 'translate-x-6' : 'translate-x-0'}`} />
              </div>
            </div>
          </Card>
        </section>

        <div className="text-center pt-8">
          <Button variant="ghost" className="text-red-500 hover:bg-red-50 hover:text-red-600">
            Clear Cache (45 MB)
          </Button>
          <p className="text-xs text-gray-400 mt-2">App Version 1.2.0 (Build 450)</p>
        </div>
      </div>
    </div>
  );
};

export default Settings;

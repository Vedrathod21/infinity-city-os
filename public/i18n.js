(function () {
  const DICTS = {
    en: {
      nav_map: "Map Explorer",
      nav_queue: "Priority Queue",
      nav_models: "Model Stack",
      nav_docs: "API Docs",
      nav_report: "Report Defect",
      cta_gps: "Use Live GPS",
      hero_title_pre: "Every road defect, ",
      hero_title_em: "mapped in real time.",
      hero_lead:
        "Open-source geospatial civic intelligence: live citizen observations, multi-model visual screening, duplicate clustering, explainable priority scoring, and independently verified municipal repairs.",
      sec_map_meta: "01 · Geospatial Command Canvas",
      sec_map_title: "Live Global Corridor Map",
      sec_queue_meta: "02 · Explainable Municipal Dispatch",
      sec_queue_title: "Prioritized Repair Queue",
      sec_wards_meta: "Global Corridor & Regional Density Analytics",
      sec_models_meta: "03 · Free-Tier Intelligence & Open API Architecture",
      sec_models_title: "Multi-Model Cascade & Geospatial Services",
      sec_verified_meta: "04 · Public Accountability & Cryptographic Federation",
      sec_verified_title: "Independently Verified Repairs",
      btn_heatmap: "Heatmap",
      btn_corridors: "Global Corridors",
      btn_fit: "Fit Global",
      btn_pilot_node: "Pilot Node",
      btn_install: "Install App",
      btn_upvote: "Me Too · Upvote",
      btn_copy_track: "Copy Tracking Link",
      btn_watch: "Notify Status",
      report_title_pre: "Report a ",
      report_title_em: "road defect",
      report_lead:
        "Stand 1–1.5 m from the pothole, keep the full cavity in frame, and hold steady. Hidden photo EXIF metadata is stripped before multi-model verification.",
      step1_title: "Photograph defect",
      step2_title: "Anchor live GPS position",
      step3_title: "Verify & dispatch",
      btn_geo: "Acquire Live GPS",
      btn_voice: "Voice Note",
      btn_send: "Send Observation",
      offline_queued: "Queued offline — will sync automatically when online.",
      status_OPEN: "Open",
      status_REOPENED: "Reopened",
      status_ASSIGNED: "Assigned",
      status_REPAIR_CLAIMED: "Repair claimed",
      status_VERIFIED_COMPLETE: "Verified complete",
      nav_authority: "Authority",
      nav_twin: "Digital Twin",
      cta_signin: "Sign In",
      sec_authority_meta: "02B · Municipal SLA, Budget & Department Routing",
      sec_authority_title: "Authority & Budget Command",
      sec_twin_meta: "03B · Predictive Hotspots & Isometric Digital Twin",
      sec_twin_title: "Global Corridor Twin & 30-Day Risk",
      sec_leaderboard_title: "Public Transparency & Citizen Leaderboard",
      btn_triage: "Run Gemini Triage Preview",
      emergency_label: "Mark Immediate Emergency (Open Manhole / Tree / Collapse — 4h SLA)",
      nav_crew: "Crew Portal",
      sec_equity_title: "Corridor Equity & Priority Calibration",
      capture_guide: "Align defect inside the gold frame · Optional 8.5–15 cm card/coin improves depth calibration",
    },
    hi: {
      nav_map: "मानचित्र",
      nav_queue: "प्राथमिकता सूची",
      nav_models: "मॉडल स्टैक",
      nav_docs: "एपीआई डॉक्स",
      nav_report: "गड्ढा रिपोर्ट करें",
      cta_gps: "लाइव GPS लें",
      hero_title_pre: "हर सड़क खराबी, ",
      hero_title_em: "रीयल-टाइम में मैप।",
      hero_lead:
        "ओपन-सोर्स सिविक इंटेलिजेंस: नागरिक फोटो और GPS, मल्टी-मॉडल AI जांच, डुप्लिकेट क्लस्टरिंग, स्पष्ट प्राथमिकता स्कोर और स्वतंत्र रूप से सत्यापित मरम्मत।",
      sec_map_meta: "01 · भू-स्थानिक कमांड कैनवास",
      sec_map_title: "लाइव ग्लोबल कॉरिडोर मानचित्र",
      sec_queue_meta: "02 · पारदर्शी नगर निगम डिस्पैच",
      sec_queue_title: "प्राथमिकता मरम्मत कतार",
      sec_wards_meta: "ग्लोबल कॉरिडोर और क्षेत्रीय विश्लेषण",
      sec_models_meta: "03 · मल्टी-मॉडल एआई और ओपन एपीआई",
      sec_models_title: "मल्टी-मॉडल कैस्केड और भू-स्थानिक सेवाएं",
      sec_verified_meta: "04 · सार्वजनिक जवाबदेही और क्रिप्टोग्राफ़िक सत्यापन",
      sec_verified_title: "स्वतंत्र रूप से सत्यापित मरम्मत",
      btn_heatmap: "हीटमैप",
      btn_corridors: "ग्लोबल कॉरिडोर",
      btn_fit: "ग्लोबल सीमा",
      btn_pilot_node: "पायलट नोड",
      btn_install: "ऐप इंस्टॉल करें",
      btn_upvote: "मैं भी · समर्थन",
      btn_copy_track: "ट्रैकिंग लिंक कॉपी",
      btn_watch: "स्थिति अलर्ट",
      report_title_pre: "सड़क गड्ढे की ",
      report_title_em: "रिपोर्ट करें",
      report_lead:
        "गड्ढे से 1–1.5 मीटर दूर खड़े रहें और स्पष्ट फोटो लें। गोपनीयता के लिए अपलोड से पहले फोटो से EXIF लोकेशन मेटाडेटा हटा दिया जाता है।",
      step1_title: "गड्ढे की फोटो लें",
      step2_title: "लाइव GPS लोकेशन जोड़ें",
      step3_title: "सत्यापित करें और भेजें",
      btn_geo: "लाइव GPS प्राप्त करें",
      btn_voice: "आवाज़ से लिखें",
      btn_send: "रिपोर्ट भेजें",
      offline_queued: "ऑफ़लाइन सहेजा गया — नेटवर्क आते ही अपने आप सिंक होगा।",
      status_OPEN: "खुला",
      status_REOPENED: "पुनः खुला",
      status_ASSIGNED: "टीम नियुक्त",
      status_REPAIR_CLAIMED: "मरम्मत दावा",
      status_VERIFIED_COMPLETE: "सत्यापित पूर्ण",
      nav_authority: "प्राधिकरण",
      nav_twin: "डिजिटल ट्विन",
      cta_signin: "साइन इन",
      sec_authority_meta: "02B · नगर निगम SLA, बजट और विभाग आवंटन",
      sec_authority_title: "अथॉरिटी और बजट कमांड",
      sec_twin_meta: "03B · संभावित गड्ढा पूर्वानुमान और डिजिटल ट्विन",
      sec_twin_title: "ग्लोबल कॉरिडोर ट्विन और 30-दिन जोखिम",
      sec_leaderboard_title: "सार्वजनिक पारदर्शिता और नागरिक लीडरबोर्ड",
      btn_triage: "Gemini एआई जांच चलाएं",
      emergency_label: "आपातकालीन स्थिति चिह्नित करें (4 घंटे SLA)",
      nav_crew: "क्रू पोर्टल",
      sec_equity_title: "सड़क समानता और प्राथमिकता कैलिब्रेशन",
      capture_guide: "गड्ढे को सुनहरे फ्रेम के भीतर रखें · कार्ड/सिक्के से गहराई माप सटीक होती है",
    },
    gu: {
      nav_map: "નકશો",
      nav_queue: "અગ્રતા યાદી",
      nav_models: "મોડેલ સ્ટેક",
      nav_docs: "API ડોક્સ",
      nav_report: "ખાડો રિપોર્ટ કરો",
      cta_gps: "લાઇવ GPS લો",
      hero_title_pre: "દરેક રસ્તાની ખામી, ",
      hero_title_em: "રીઅલ-ટાઇમમાં મેપ થયેલ.",
      hero_lead:
        "ઓપન-સોર્સ સિવિક ઇન્ટેલિજન્સ: નાગરિક ફોટો અને GPS, મલ્ટી-મોડેલ AI તપાસ, ડુપ્લિકેટ ક્લસ્ટરિંગ, સ્પષ્ટ અગ્રતા સ્કોર અને સ્વતંત્ર રીતે ચકાસાયેલ સમારકામ.",
      sec_map_meta: "01 · ભૂ-અવકાશી કમાન્ડ કેનવાસ",
      sec_map_title: "લાઇવ ગ્લોબલ કોરિડોર નકશો",
      sec_queue_meta: "02 · પારદર્શક મ્યુનિસિપલ ડિસ્પેચ",
      sec_queue_title: "અગ્રતા સમારકામ કતાર",
      sec_wards_meta: "ગ્લોબલ કોરિડોર અને પ્રાદેશિક વિશ્લેષણ",
      sec_models_meta: "03 · મલ્ટી-મોડેલ AI અને ઓપન API",
      sec_models_title: "મલ્ટી-મોડેલ કાસ્કેડ અને ભૂ-અવકાશી સેવાઓ",
      sec_verified_meta: "04 · જાહેર જવાબદારી અને ક્રિપ્ટોગ્રાફિક ચકાસણી",
      sec_verified_title: "સ્વતંત્ર રીતે ચકાસાયેલ સમારકામ",
      btn_heatmap: "હીટમેપ",
      btn_corridors: "ગ્લોબલ કોરિડોર",
      btn_fit: "ગ્લોબલ સીમા",
      btn_pilot_node: "પાયલોટ નોડ",
      btn_install: "એપ ઇન્સ્ટોલ કરો",
      btn_upvote: "હું પણ · સમર્થન",
      btn_copy_track: "ટ્રેકિંગ લિંક કોપી",
      btn_watch: "સ્ટેટસ એલર્ટ",
      report_title_pre: "રસ્તાના ખાડાની ",
      report_title_em: "જાણ કરો",
      report_lead:
        "ખાડાથી 1–1.5 મીટર દૂર ઊભા રહો અને સ્પષ્ટ ફોટો લો. ગોપનીયતા માટે અપલોડ પહેલાં ફોટોમાંથી EXIF મેટાડેટા દૂર કરવામાં આવે છે.",
      step1_title: "ખાડાનો ફોટો પાડો",
      step2_title: "લાઇવ GPS સ્થાન મેળવો",
      step3_title: "ચકાસો અને મોકલો",
      btn_geo: "લાઇવ GPS લો",
      btn_voice: "અવાજ નોંધ",
      btn_send: "રિપોર્ટ મોકલો",
      offline_queued: "ઓફલાઇન સાચવ્યું — નેટવર્ક મળતાં આપમેળે મોકલાશે.",
      status_OPEN: "ખુલ્લું",
      status_REOPENED: "ફરી ખુલ્લું",
      status_ASSIGNED: "ટીમ સોંપેલ",
      status_REPAIR_CLAIMED: "સમારકામ દાવો",
      status_VERIFIED_COMPLETE: "ચકાસાયેલ પૂર્ણ",
      nav_authority: "અધિકારી",
      nav_twin: "ડિજિટલ ટ્વિન",
      cta_signin: "સાઇન ઇન",
      sec_authority_meta: "02B · મ્યુનિસિપલ SLA, બજેટ અને વિભાગ",
      sec_authority_title: "ઓથોરિટી અને બજેટ કમાન્ડ",
      sec_twin_meta: "03B · પૂર્વાનુમાનિત હોટસ્પોટ્સ અને ડિજિટલ ટ્વિન",
      sec_twin_title: "ગ્લોબલ કોરિડોર ટ્વિન અને 30-દિવસ જોખમ",
      sec_leaderboard_title: "જાહેર પારદર્શિતા અને નાગરિક લીડરબોર્ડ",
      btn_triage: "Gemini AI તપાસ ચલાવો",
      emergency_label: "તાત્કાલિક કટોકટી ચિહ્નિત કરો (4 કલાક SLA)",
      nav_crew: "ક્રૂ પોર્ટલ",
      sec_equity_title: "કોરિડોર સમાનતા અને અગ્રતા કેલિબ્રેશન",
      capture_guide: "ખામીને સોનેરી ફ્રેમની અંદર રાખો · કાર્ડ/સિક્કાથી ઊંડાઈની ગણતરી ચોક્કસ થાય છે",
    },
  };

  function getLang() {
    const saved = localStorage.getItem("icos_lang");
    return saved && DICTS[saved] ? saved : "en";
  }

  function t(key) {
    const lang = getLang();
    return (DICTS[lang] && DICTS[lang][key]) || DICTS.en[key] || key;
  }

  function applyI18n(root = document) {
    const lang = getLang();
    document.documentElement.lang = lang;
    root.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (k) el.textContent = t(k);
    });
    root.querySelectorAll("[data-lang-btn]").forEach((btn) => {
      const active = btn.getAttribute("data-lang-btn") === lang;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function setLang(lang) {
    if (!DICTS[lang]) return;
    localStorage.setItem("icos_lang", lang);
    applyI18n();
    window.dispatchEvent(new CustomEvent("icos:langchange", { detail: { lang } }));
  }

  window.ICOSI18n = { getLang, setLang, t, applyI18n };
})();

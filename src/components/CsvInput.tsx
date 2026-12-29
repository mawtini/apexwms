import React, { useState } from 'react';
import { AlertTriangle, Upload } from 'lucide-react';
import { decodeCsv } from '../utils/orderImport';

interface CsvInputProps {
  text: string;
  fileName: string; // '' = the text was pasted
  onLoad: (text: string, fileName: string) => void;
  hint: string;
  pasteHint: string;
}

/** Choose or drop a CSV file, or paste cells copied from Excel. */
export const CsvInput: React.FC<CsvInputProps> = ({ text, fileName, onLoad, hint, pasteHint }) => {
  const [error, setError] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);

  const loadFile = async (file: File) => {
    if (!/\.(csv|txt)$/i.test(file.name)) {
      onLoad('', '');
      setError(
        /\.xls[xmb]?$/i.test(file.name)
          ? 'This is an Excel file. In Excel, open the right sheet and use File > Save As > "CSV UTF-8 (Comma delimited)". Then choose that .csv file. Or copy the cells in Excel and paste them here.'
          : 'Please choose a .csv file. PDF files cannot be read yet.'
      );
      return;
    }
    setError('');
    onLoad(decodeCsv(await file.arrayBuffer()), file.name);
  };

  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragOver(false);
            if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
          }}
          className={`border-2 border-dashed rounded-xl p-4 flex flex-col items-center justify-center text-center cursor-pointer ${
            isDragOver ? 'border-indigo-500 bg-indigo-50' : 'border-slate-300 hover:border-indigo-400 bg-slate-50'
          }`}
        >
          <input
            type="file"
            accept=".csv,.txt"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.[0]) loadFile(e.target.files[0]);
              e.target.value = ''; // so the same file can be chosen again after a correction
            }}
          />
          <Upload className="w-6 h-6 text-indigo-500 mb-1" />
          <span className="text-xs font-bold text-slate-800">{fileName || 'Click to choose a CSV file, or drop it here'}</span>
          <span className="text-[11px] text-slate-500 mt-0.5">{hint}</span>
        </label>
        <textarea
          rows={4}
          aria-label="Paste cells from Excel"
          value={fileName ? '' : text}
          onChange={(e) => {
            setError('');
            onLoad(e.target.value, '');
          }}
          placeholder={pasteHint}
          className="w-full bg-slate-50 border border-slate-300 rounded-xl p-3 text-xs font-mono focus:bg-white focus:outline-none focus:border-indigo-500"
        />
      </div>
      {error && (
        <div role="alert" className="p-2.5 border rounded-lg text-xs flex items-start space-x-2 bg-rose-50 border-rose-300 text-rose-800 font-bold">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </>
  );
};

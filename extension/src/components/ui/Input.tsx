import React from 'react';
import { cn } from '../../lib/utils';

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, label, ...props }, ref) => {
    return (
      <div className="space-y-2">
        {label && <label className="text-sm font-medium text-gray-700">{label}</label>}
        <input
          ref={ref}
          className={cn(
            'w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm',
            'focus:outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100',
            'disabled:opacity-50 disabled:cursor-not-allowed',
            'transition-colors',
            className
          )}
          {...props}
        />
      </div>
    );
  }
);

Input.displayName = 'Input';

interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, label, ...props }, ref) => {
    return (
      <div className="space-y-2">
        {label && <label className="text-sm font-medium text-gray-700">{label}</label>}
        <textarea
          ref={ref}
          className={cn(
            'w-full px-3 py-2 border-2 border-gray-200 rounded-lg text-sm resize-y min-h-[80px]',
            'focus:outline-none focus:border-primary-500 focus:ring-2 focus:ring-primary-100',
            'disabled:opacity-50 disabled:cursor-not-allowed',
            'transition-colors',
            className
          )}
          {...props}
        />
      </div>
    );
  }
);

Textarea.displayName = 'Textarea';

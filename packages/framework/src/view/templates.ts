/**
 * Framework mail views shipped with the package so `laravel::` resolves without a filesystem.
 * Sources: `laravel-rust-0.1.4/resources/views/mail/{message,layout,components}.html`.
 * An application overrides one with `resources/views/vendor/laravel/mail/<name>.html`.
 */

export const FRAMEWORK_VIEWS: Record<string, string> = {
  "laravel::mail.message": `{#- Extend this view to write an email: put the body in \`content\`, and optionally fine print in \`subcopy\`. -#}
{% extends "laravel::mail.layout" %}
{% import "laravel::mail.components" as mail %}

{% block header %}{{ mail.header(app_name, app_url, logo=mail_logo) }}{% endblock %}

{% block footer %}{% call mail.footer() %}&copy; {{ app_name }}. All rights reserved.{% endcall %}{% endblock %}
`,
  "laravel::mail.layout": `{#-
    The frame every email shares. \`message\` fills it with a header, a footer, and the email's own
    blocks. Colors are Tailwind's zinc scale as hex, since mail clients don't read OKLCH.
-#}
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>{{ app_name }}</title>
<style>
body { margin: 0; padding: 0; background-color: #ffffff; }
.content h1 { margin: 0 0 24px; color: #09090b; font-size: 24px; font-weight: 600; line-height: 1.3; letter-spacing: -0.02em; }
.content h2 { margin: 32px 0 16px; color: #09090b; font-size: 20px; font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; }
.content h3 { margin: 24px 0 12px; color: #09090b; font-size: 16px; font-weight: 600; line-height: 1.4; }
.content p { margin: 0 0 16px; }
.content a { color: #09090b; text-decoration: underline; }
.fine-print a { color: #71717b; text-decoration: underline; }
.content strong, .content b { color: #09090b; font-weight: 600; }
.content ul, .content ol { margin: 0 0 16px; padding-left: 24px; }
.content li { margin: 0 0 4px; }
.content code { background-color: #f4f4f5; border-radius: 4px; padding: 2px 4px; font-size: 14px; }
.content .table table { width: 100%; border-collapse: collapse; margin: 0 0 16px; }
.content .table th { border-bottom: 1px solid #e4e4e7; padding: 8px 12px 8px 0; color: #71717b; font-size: 14px; font-weight: 500; text-align: left; }
.content .table td { border-bottom: 1px solid #e4e4e7; padding: 10px 12px 10px 0; color: #18181b; text-align: left; }
@media only screen and (max-width: 600px) {
.inner { width: 100% !important; }
.inner-cell { padding: 32px 20px !important; }
}
</style>
{% block head %}{% endblock %}
</head>
<body style="margin: 0; padding: 0; background-color: #ffffff;">
<table class="wrapper" width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background-color: #ffffff;">
<tr>
<td align="center">
<table class="inner" width="560" cellpadding="0" cellspacing="0" role="presentation" style="width: 560px; max-width: 100%;">
<tr>
<td class="inner-cell" style="padding: 48px 24px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.6; color: #18181b; text-align: left;">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation">
{% block header %}{% endblock %}
<tr>
<td class="content" style="color: #18181b; font-size: 16px; line-height: 1.6;">
{% block content %}{% endblock %}
</td>
</tr>
<tr>
<td style="padding-top: 24px;">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation">
<tr>
<td class="fine-print" style="padding-top: 24px; border-top: 1px solid #e4e4e7; color: #71717b; font-size: 14px; line-height: 1.6;">
{% block subcopy %}{% endblock %}
{% block footer %}{% endblock %}
</td>
</tr>
</table>
</td>
</tr>
</table>
</td>
</tr>
</table>
</td>
</tr>
</table>
</body>
</html>
`,
  "laravel::mail.components": `{#-
    Laravel's mail components. Import them with
    \`{% import "laravel::mail.components" as mail %}\`.

    Each email renders twice: once as its HTML body, and once as markup that becomes its plain text
    body. \`mail_text\` is true in the second render, so a component can give simpler markup there.

    Styles are inline, because some mail clients ignore \`<style>\` blocks. Colors are Tailwind's
    zinc scale as hex.
-#}

{% macro button(label, url, color="primary", align="left") -%}
{%- if mail_text -%}
<p><a href="{{ url }}">{{ label }}</a></p>
{%- else -%}
{%- set secondary = color == "secondary" -%}
<table class="action" align="{{ align }}" cellpadding="0" cellspacing="0" role="presentation" style="margin: 8px 0 24px;">
<tr>
<td class="button-cell" align="center" bgcolor="{{ '#ffffff' if secondary else '#09090b' }}" style="border-radius: 6px; background-color: {{ '#ffffff' if secondary else '#09090b' }};{% if secondary %} border: 1px solid #e4e4e7;{% endif %}">
<a href="{{ url }}" class="button button-{{ color }}" target="_blank" rel="noopener" style="display: inline-block; padding: 12px 20px; border-radius: 6px; color: {{ '#09090b' if secondary else '#ffffff' }}; font-size: 14px; font-weight: 600; line-height: 1; text-decoration: none;">{{ label }}</a>
</td>
</tr>
</table>
<div style="clear: both; line-height: 0; font-size: 0;">&nbsp;</div>
{%- endif -%}
{%- endmacro %}

{% macro panel() -%}
{%- if mail_text -%}
<blockquote>{{ caller() }}</blockquote>
{%- else -%}
<table class="panel" width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin: 0 0 24px;">
<tr>
<td class="panel-content" bgcolor="#fafafa" style="padding: 16px 20px; border: 1px solid #e4e4e7; border-radius: 8px; background-color: #fafafa; color: #18181b; font-size: 15px; line-height: 1.6;">{{ caller() }}</td>
</tr>
</table>
{%- endif -%}
{%- endmacro %}

{% macro table() -%}
<div class="table" style="margin: 0 0 24px;">{{ caller() }}</div>
{%- endmacro %}

{% macro subcopy() -%}
<div class="subcopy" style="margin: 0 0 16px; color: #71717b; font-size: 14px; line-height: 1.6; word-break: break-word;">{{ caller() }}</div>
{%- endmacro %}

{% macro header(name, url, logo=none) -%}
<tr>
<td class="header" style="padding: 0 0 40px;">
<a href="{{ url }}" style="color: #09090b; font-size: 18px; font-weight: 600; letter-spacing: -0.01em; text-decoration: none;">
{%- if logo -%}
<img src="{{ logo }}" alt="{{ name }}" height="32" style="display: block; height: 32px; width: auto; border: 0;">
{%- else -%}
{{ name }}
{%- endif -%}
</a>
</td>
</tr>
{%- endmacro %}

{% macro footer() -%}
<div class="footer" style="color: #9f9fa9; font-size: 13px; line-height: 1.6;">{{ caller() }}</div>
{%- endmacro %}
`,
};
